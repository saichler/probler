#!/usr/bin/env bash
# Every 30s: conversations and messages saved on each chat-orm replica, and chat-orm CPU.
# Usage: drain-sampler.sh <out>
OUT="$1"; K="kubectl --context kind-probler -n probler"
while true; do
  line="$(date +%T)"
  for r in $($K get pods --no-headers -o custom-columns=:metadata.name | sed -n "s/^probler-chat-orm-\([0-9]*\)$/\1/p"); do
    c=$($K exec probler-chat-orm-$r -c probler-chat-orm -- su postgres -c \
      "psql -d problerchat_0$r -tAc 'select count(*) from chatconversation'; psql -d problerchat_0$r -tAc 'select count(*) from chatmessage'" 2>/dev/null | tr '\n' ' ')
    line="$line r$r(conv,msgs)=[${c}]"
  done
  cpu=$($K top pods --no-headers 2>/dev/null | awk '/chat-orm/{printf "%s=%s ",$1,$2}')
  echo "$line $cpu" >> "$OUT"
  sleep 30
done
