# Read only systemd unit identities and states. The wildcard covers versioned PHP-FPM.
export LC_ALL=C
printf 'epoch '
date +%s || exit 1
systemctl show --no-pager --property=Id,LoadState,ActiveState \
    nginx.service php-fpm.service 'php*-fpm.service' mysql.service mariadb.service \
    redis.service redis-server.service postgresql.service docker.service 2>/dev/null |
awk -F= '
    function emit() {
        if (id != "" && load == "loaded") print id, state
        id=""; state=""; load=""
    }
    /^$/ {emit()}
    $1=="Id" {id=$2}
    $1=="LoadState" {load=$2}
    $1=="ActiveState" {state=$2}
    END {emit()}
'
