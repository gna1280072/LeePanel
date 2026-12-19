# Executed over the selected SSH channel. No uploads, temporary files or sudo.
export LC_ALL=C
date '+%s %z' || exit 1
systemctl is-active nginx 2>/dev/null || :
echo END_STATE

# Only accept explicit per-site paths in an enabled vhost. Reject ambiguous
# ownership, multiple server blocks and shared or missing log directives.
sample() {
    kind_name=$1
    shift
    path="/var/log/nginx/$domain.$kind_name.log"
    [ -f "$path" ] && [ ! -L "$path" ] && [ -r "$path" ] || { echo unavailable; return; }
    awk -v domain="$domain" -v path="$path" -v kind="${kind_name}_log" '
        FNR == 1 { owner=0; blocks=0 }
        { sub(/#.*/, ""); gsub(/;/," ") }
        $1 == "server" { blocks++ }
        $1 == "server_name" {
            for (i=2; i<=NF; i++) if ($i == domain) owner=1
        }
        $1 == kind && $2 == path { matches++; file=FILENAME }
        { owners[FILENAME]=owner; counts[FILENAME]=blocks }
        END { exit !(matches==1 && owners[file] && counts[file]==1) }
    ' "$@" 2>/dev/null || { echo unverified; return; }
    data=$(tail -c 65537 "$path" 2>/dev/null && printf .) || { echo unavailable; return; }
    printf 'ok:'
    printf '%s' "${data%.}" | base64 -w0 || exit 1
    printf '\n'
}
read_log() {
    kind_name=$1
    set --
    for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf /www/server/panel/vhost/nginx/*.conf /www/server/nginx/conf/vhost/*.conf; do
        [ -f "$f" ] && [ -r "$f" ] && set -- "$@" "$f"
    done
    [ "$#" -gt 0 ] || { echo unverified; return; }
    sample "$kind_name" "$@"
}
read_log access
read_log error
