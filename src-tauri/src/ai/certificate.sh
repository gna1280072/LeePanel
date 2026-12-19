# Read only the public certificate named by an unambiguous, enabled vhost.
export LC_ALL=C
printf 'epoch '
date +%s || exit 1
set --
for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf /www/server/panel/vhost/nginx/*.conf /www/server/nginx/conf/vhost/*.conf; do
    [ -f "$f" ] && [ -r "$f" ] && set -- "$@" "$f"
done
[ "$#" -gt 0 ] || exit 0
cert=$(awk -v domain="$domain" '
    function finish() {
        if (owner && path != "") {
            if (multiple || (found != "" && found != path)) ambiguous=1
            found=path
        }
        owner=0; multiple=0; path=""
    }
    FNR == 1 { finish(); block=0 }
    { sub(/#.*/, ""); gsub(/[;"]/," ") }
    $1 == "server" { finish(); block=1 }
    block && $1 == "server_name" {
        for (i=2; i<=NF; i++) if (tolower($i) == tolower(domain)) owner=1
    }
    block && $1 == "ssl_certificate" {
        if (path != "" && path != $2) multiple=1
        path=$2
    }
    END { finish(); if (!ambiguous) print found }
' "$@" 2>/dev/null) || exit 0
case "$cert" in
    *..*|*'$'*|*.key|*/privkey.pem) exit 0 ;;
    /etc/letsencrypt/live/*) source=letsencrypt ;;
    /etc/nginx/ssl/*|/www/server/panel/vhost/cert/*) source=custom ;;
    /etc/ssl/certs/*|/etc/nginx/cert/*) source=other ;;
    *) exit 0 ;;
esac
[ -f "$cert" ] && [ -r "$cert" ] || exit 0
dates=$(openssl x509 -in "$cert" -noout -dates 2>/dev/null) || exit 0
printf 'source %s\n' "$source"
for label in notBefore notAfter; do
    stamp=$(printf '%s\n' "$dates" | sed -n "s/^$label=//p")
    [ -n "$stamp" ] || continue
    secs=$(date -u -d "$stamp" +%s 2>/dev/null) && printf '%s %s\n' "$label" "$secs"
done
count=$(grep -c '^-----BEGIN CERTIFICATE-----' "$cert" 2>/dev/null) && printf 'count %s\n' "$count"
openssl x509 -in "$cert" -noout -ext subjectAltName 2>/dev/null | sed -n 's/^[[:space:]]*\(.*DNS:.*\)$/san \1/p'
