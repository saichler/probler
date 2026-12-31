#!/usr/bin/env bash
# 10K users, 1 node, 5 cyclic chats/user, llmsim 1s (5m ramp, 15m hold).
# Grabs pprof (5s CPU + heap) of chat-agent, chat and chat-router through the
# Health API: one baseline when the hold starts, then every time chat-agent
# CPU (30s cgroup sample) is >= $PEAK cores, at most every 45s, max 8 sets.
set -u
SP="$(cd "$(dirname "$0")" && pwd)"
TANTO="$(cd "$SP/.." && pwd)"
K8S="$(cd "$TANTO/../../../k8s" && pwd)"
LLMSIM_CA="${LLMSIM_CA:-$(cd "$TANTO/../../../.." && pwd)/l8opensim/go/llmsim/certs/llmsim-ca.crt}"
PEAK=${PEAK:-4}
OUT=$TANTO/results/s10000-pprof-$(date +%Y%m%d-%H%M); PP=$OUT/pprof
mkdir -p "$PP"; echo "OUT=$OUT"
curl -sf -m3 localhost:9080/health >/dev/null || { echo "llmsim down"; exit 1; }
(cd "$K8S" && ./sim-stop.sh && kindctl stop probler && kindctl start probler 3 0 --port 2443 && ./deploy-kind.sh) > "$OUT/kind-refresh.log" 2>&1 || { echo "cluster refresh failed"; exit 1; }
echo "$(date +%T) cluster up"
(cd "$TANTO" && N=10000 OUT=$OUT ./run-scale-test.sh seed > "$OUT/run-seed.log" 2>&1)
(cd "$TANTO" && N=10000 ./reprepare.sh > "$OUT/reprepare.log" 2>&1)
echo "$(date +%T) seeded: $(grep -h 'prepare:' "$OUT/reprepare.log")"
"$SP/res-monitor.sh" "$OUT/resources.csv" "$OUT/conversations.log" & mon=$!
(cd "$TANTO" && N=10000 STAGES=10000 OUT=$OUT ./run-scale-test.sh stages > "$OUT/run.log" 2>&1) & load=$!
grab() { local ps=(); for a in chat-agent chat-00 chat-router; do "$SP/pprof-grab.sh" $a "$PP" "$1-${a}" & ps+=($!); done; wait "${ps[@]}"; }
base=0; n=0; last=0; seen=""
while kill -0 $load 2>/dev/null; do
  sleep 5
  if [ $base = 0 ] && tail -1 "$OUT/stages.csv" 2>/dev/null | grep -q ',S10000,10000,'; then
    echo "$(date +%T) baseline (hold started)"; grab "$(date +%H%M%S)-base"; base=1
  fi
  l=$(grep ',probler-chat-agent-0,' "$OUT/resources.csv" 2>/dev/null | tail -1)
  [ -z "$l" ] || [ "$l" = "$seen" ] && continue; seen=$l
  cpu=${l##*,}
  if awk -v c="$cpu" -v p="$PEAK" 'BEGIN{exit !(c>=p)}' && [ $n -lt 8 ] && [ $(( $(date +%s) - last )) -ge 45 ]; then
    n=$((n+1)); last=$(date +%s); echo "$(date +%T) PEAK agent cpu=$cpu -> set $n"; grab "$(date +%H%M%S)-peak$n-cpu$cpu"
  fi
done
echo "$(date +%T) load ended: $(grep -E '^stage +10000' "$OUT/stages.log" | tail -1)"
sleep 60; kill $mon 2>/dev/null; pkill -P $mon 2>/dev/null
echo "$(date +%T) done; $(ls "$PP" | wc -l) profile files"
