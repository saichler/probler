#!/usr/bin/env bash
# Every 30s: memory (cgroup memory.current, MiB) and CPU (cgroup usage, cores
# over the interval) of each chat pod; every 2 minutes also messages per
# conversation saved on chat-orm. Usage: res-monitor.sh <out.csv> <conv.log>
# KCTX picks the kubectl context (default kind-probler) and PODS the pods.
OUT="$1"; CONV="$2"; K="kubectl --context ${KCTX:-kind-probler} -n probler"
PODS="${PODS:-probler-chat-0 probler-chat-orm-0 probler-chat-router-0 probler-chat-users-0 probler-chat-agent-0}"
declare -A last; lastT=0; i=0
echo "time,pod,mem_mib,cpu_cores" > "$OUT"
while true; do
  now=$(date +%s.%N)
  # Read every pod at once: one kubectl exec after the other takes minutes
  # on a loaded cluster.
  tmp=$(mktemp -d)
  for p in $PODS; do
    c=${p%-[0-9]*}
    $K exec $p -c $c -- sh -c 'echo $(cat /sys/fs/cgroup/memory.current) $(sed -n "s/^usage_usec //p" /sys/fs/cgroup/cpu.stat)' > "$tmp/$p" 2>/dev/null &
  done
  wait
  for p in $PODS; do
    read -r mem usec < "$tmp/$p"
    [ -z "$mem" ] && continue
    cores=""
    if [ -n "${last[$p]:-}" ]; then cores=$(awk -v u="$usec" -v l="${last[$p]}" -v n="$now" -v t="$lastT" 'BEGIN{printf "%.2f", (u-l)/((n-t)*1000000)}'); fi
    last[$p]=$usec
    echo "$(date +%T),$p,$((mem/1048576)),$cores" >> "$OUT"
  done
  rm -rf "$tmp"
  lastT=$now
  if [ $((i % 4)) -eq 0 ]; then
    echo "$(date +%T) $($K exec probler-chat-orm-0 -c probler-chat-orm -- su postgres -c "psql -d problerchat_00 -At -F ' ' -c \"select 'convs', count(*), 'msgs', sum(n), 'avg', round(avg(n),1), 'max', max(n), 'over50', count(*) filter (where n>50) from (select count(*) n from chatmessage group by conversationid) t\"" 2>/dev/null)" >> "$CONV"
  fi
  i=$((i+1)); sleep 30
done
