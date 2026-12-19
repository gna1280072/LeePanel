# Linux, read-only. Emit counters only, never process names, arguments or paths.
export LC_ALL=C
cpu_sample() {
    awk -v key="$1" '$1 == "cpu" {print key, $2,$3,$4,$5,$6,$7,$8,$9; exit}' /proc/stat
}
cpu_sample start
sleep 2 || exit 1
cpu_sample end
awk '/^cpu[0-9]+ / {n++} END {if(n) print "cores", n}' /proc/stat
awk 'NR==1 {print "load", $1,$2,$3}' /proc/loadavg
awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ && $3=="kB" {print $1, $2}' /proc/meminfo
df -Pk / 2>/dev/null | awk 'NR==2 {print "root", $5}'
df -Pi / 2>/dev/null | awk 'NR==2 {print "inodes", $5}'
printf 'epoch '
date +%s
