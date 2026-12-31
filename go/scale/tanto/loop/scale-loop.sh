#!/usr/bin/env bash
# Tanto scale loop: START, START+STEP, ... until the first failing stage, then
# bisects the last step down to RES users. Every stage runs on a fresh KIND
# cluster: seed N users, fresh conversations (reprepare), the stage (5m ramp,
# 15m hold; run-scale-test.sh env such as CHATS, PARALLEL, THINK applies),
# then waits for chat-orm to save everything (at most 30 minutes). Pod memory
# and CPU go to each stage's resources.csv (res-monitor.sh); summary lines to
# $SUMMARY. TAG names the stage directories, LAST_PASS seeds the bisect,
# ONLY=1 runs just the START stage.
# Overload example: PARALLEL=1 THINK=0s..0s START=100 STEP=100 RES=25 ./scale-loop.sh
set -u
SP="$(cd "$(dirname "$0")" && pwd)"
TANTO="$(cd "$SP/.." && pwd)"
K8S="$(cd "$TANTO/../../../k8s" && pwd)"
LLMSIM_CA="${LLMSIM_CA:-$(cd "$TANTO/../../../.." && pwd)/l8opensim/go/llmsim/certs/llmsim-ca.crt}"
SAMPLER=$SP/drain-sampler.sh
SUMMARY=${SUMMARY:-$TANTO/results/scale-loop-$(date +%Y%m%d).txt}
START=${START:-12000}
STEP=${STEP:-2000}
RES=${RES:-500}

log() { echo "$(date '+%F %T') $*" | tee -a "$SUMMARY"; }

conv0() { tail -$1 "$2" 2>/dev/null | head -1 | sed -n 's/.*r0(conv,msgs)=\[\([0-9]*\).*/\1/p'; }

# run_stage <users>: prints PASS or FAIL as its last line on stdout.
run_stage() {
  local S=$1 OUT=$TANTO/results/s$1-chats5-lat1s-${TAG:-x}-$(date +%Y%m%d-%H%M)-loop
  mkdir -p "$OUT"
  log "stage $S: fresh cluster -> $OUT"
  (cd "$K8S" && ./sim-stop.sh && kindctl stop probler && kindctl start probler 3 0 --port 2443 && ./deploy-kind.sh) > "$OUT/kind-refresh.log" 2>&1 || { log "stage $S: cluster refresh failed"; echo FAIL; return; }
  curl -sf -m3 --cacert "$LLMSIM_CA" https://localhost:9080/health > /dev/null || { log "stage $S: llmsim is down"; echo FAIL; return; }
  (cd "$TANTO" && N=$S OUT=$OUT ./run-scale-test.sh seed > "$OUT/run-seed.log" 2>&1)
  (cd "$TANTO" && N=$S ./reprepare.sh > "$OUT/reprepare.log" 2>&1)
  "$SAMPLER" "$OUT/drain.log" & local sp=$!
  "$SP/res-monitor.sh" "$OUT/resources.csv" "$OUT/conversations.log" & local mp=$!
  (cd "$TANTO" && N=$S STAGES=$S OUT=$OUT ./run-scale-test.sh stages > "$OUT/run.log" 2>&1)
  local verdict
  verdict=$(grep -E "^stage +$S +(PASS|FAIL)" "$OUT/stages.log" | tail -1)
  # Wait for chat-orm to stop saving conversations (3 equal samples), at most 30 minutes.
  local until=$(( $(date +%s) + 1800 ))
  while [ "$(date +%s)" -lt "$until" ]; do
    a=$(conv0 1 "$OUT/drain.log"); b=$(conv0 2 "$OUT/drain.log"); c=$(conv0 3 "$OUT/drain.log")
    [ -n "$a" ] && [ "$a" = "$b" ] && [ "$b" = "$c" ] && break
    sleep 15
  done
  kill $sp $mp 2>/dev/null; pkill -P $mp 2>/dev/null
  local ended saved
  ended=$(tail -1 "$OUT/stages.csv" | cut -d, -f1)
  saved=$(awk -v c="$(conv0 1 "$OUT/drain.log")" 'index($0,"r0(conv,msgs)=["c" ")>0{print $1; exit}' "$OUT/drain.log")
  log "stage $S: ${verdict:-no verdict} | load ended ${ended:11:8}, conversations $(conv0 1 "$OUT/drain.log") all saved by $saved"
  case "$verdict" in *PASS*) echo PASS ;; *) echo FAIL ;; esac
}

if [ -n "${ONLY:-}" ]; then  # ONLY=1: just the START stage
  log "=== single stage $START (1 node, ${TAG:-}) ==="; run_stage $START > /dev/null; exit 0
fi
log "=== scale loop (1 node, 5 cyclic chats/user, llmsim 1s ${TAG:-}): from $START by $STEP, bisect to $RES ==="
S=$START; last_pass=${LAST_PASS:-0}
while :; do
  if [ "$(run_stage $S | tail -1)" = PASS ]; then last_pass=$S; S=$((S + STEP)); else break; fi
done
lo=$last_pass; hi=$S
log "first failure at $hi; last pass $lo; bisecting"
while [ $((hi - lo)) -gt $RES ]; do
  mid=$(( (lo + hi) / 2 / RES * RES ))
  [ "$mid" -le "$lo" ] && mid=$((lo + RES))
  if [ "$(run_stage $mid | tail -1)" = PASS ]; then lo=$mid; else hi=$mid; fi
done
log "=== sweet spot: $lo users pass, $hi fail ==="
