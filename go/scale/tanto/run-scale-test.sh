#!/usr/bin/env bash
# Runs the Tanto scale test phases of plans/tanto-scale-test.md against the
# kind deployment. Each phase can run alone: ./run-scale-test.sh <phase>
#   smoke | seed | stages | burst | soak | faults | all
# Results go to results/<timestamp>/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LLMSIM="${LLMSIM:-http://localhost:9080}"            # llmsim as seen from this host
CATALOG="${CATALOG:-${SCRIPT_DIR}/../../../../l8opensim/go/llmsim/scenarios/catalog/conversation.json}"
N="${N:-10000}"
STAGES="${STAGES:-100,500,1000,2500,5000,10000}"
RAMP="${RAMP:-5m}"
HOLD="${HOLD:-15m}"
KCTX="${KCTX:-kind-probler}"
OUT="${OUT:-${SCRIPT_DIR}/results/$(date +%Y%m%d-%H%M%S)}"
BIN="${OUT}/tanto-scale"
STATE="${SCRIPT_DIR}/tanto-scale-state.json"

mkdir -p "${OUT}"
(cd "${SCRIPT_DIR}" && GOWORK=off go build -o "${BIN}" .)
TS=("${BIN}")
ADMIN_USER="${ADMIN_USER:-admin}"           # needs the TEST security image (admin without TFA)
ADMIN_PASS="${ADMIN_PASS:-abAdmin123!}"
COMMON=(-state "${STATE}" -n "${N}" -catalog "${CATALOG}" -admin-user "${ADMIN_USER}" -admin-pass "${ADMIN_PASS}")

# Background samplers: pod CPU/memory and llmsim stats every 30s.
start_samplers() {
  ( while true; do
      echo "=== $(date +%T)"; kubectl --context "${KCTX}" -n probler top pods --no-headers 2>/dev/null || true
      sleep 30
    done ) > "${OUT}/kubectl-top.log" 2>&1 &
  SAMPLERS=($!)
  ( while true; do
      echo "{\"time\":\"$(date +%T)\",\"stats\":$(curl -s -m5 "${LLMSIM}/sim/stats" || echo null)}"
      sleep 30
    done ) > "${OUT}/llmsim-stats.jsonl" 2>&1 &
  SAMPLERS+=($!)
}
stop_samplers() {
  for p in "${SAMPLERS[@]:-}"; do kill "$p" 2>/dev/null || true; done
  kubectl --context "${KCTX}" -n probler get pods -o wide > "${OUT}/pods-end.txt" 2>&1 || true
}
trap stop_samplers EXIT

profile() { curl -s -X PUT "${LLMSIM}/sim/profile" -d "$1"; echo; }

smoke() {
  echo "== smoke: llmsim, then one user, one turn"
  curl -sf "${LLMSIM}/health"; echo
  kubectl --context "${KCTX}" -n probler exec probler-chat-agent-0 -- \
    sh -c 'wget -qO- -T5 "$0/health" || curl -s -m5 "$0/health"' "${LLMSIM_FROM_POD:-http://172.18.0.1:9080}" || {
      echo "chat-agent cannot reach llmsim"; exit 1; }
  echo
  "${TS[@]}" seed-users "${COMMON[@]}" -n 1
  "${TS[@]}" login "${COMMON[@]}" -n 1
  "${TS[@]}" prepare "${COMMON[@]}" -n 1
  "${TS[@]}" run "${COMMON[@]}" -n 1 -stages 1 -ramp 1s -hold 60s -think 5s..10s -csv "${OUT}/smoke.csv" | tee "${OUT}/smoke.log"
}

seed() {
  echo "== seed ${N} users"
  "${TS[@]}" seed-users "${COMMON[@]}" -concurrency 50 | tee "${OUT}/seed-users.log"
  "${TS[@]}" count-users "${COMMON[@]}" | tee "${OUT}/count-users.log"
  "${TS[@]}" login "${COMMON[@]}" -concurrency 50 | tee "${OUT}/login.log"
  "${TS[@]}" prepare "${COMMON[@]}" -concurrency 50 | tee "${OUT}/prepare.log"
}

stages() {
  echo "== stages ${STAGES}"
  profile '{"name":"default"}'
  "${TS[@]}" run "${COMMON[@]}" -stages "${STAGES}" -ramp "${RAMP}" -hold "${HOLD}" -think 5s..30s \
    -csv "${OUT}/stages.csv" | tee "${OUT}/stages.log"
}

burst() {
  echo "== burst: ${N} users, 0-2s think, 2 minutes"
  profile '{"name":"default"}'
  "${TS[@]}" run "${COMMON[@]}" -stages "${N}" -ramp 1m -hold 2m -think 0s..2s -stop-on-fail=false \
    -csv "${OUT}/burst.csv" | tee "${OUT}/burst.log"
}

soak() {
  local users="${SOAK_USERS:?set SOAK_USERS to the highest passing stage}"
  echo "== soak: ${users} users for ${SOAK_HOLD:-2h}"
  profile '{"name":"default"}'
  "${TS[@]}" run "${COMMON[@]}" -stages "${users}" -ramp "${RAMP}" -hold "${SOAK_HOLD:-2h}" -think 5s..30s \
    -stop-on-fail=false -csv "${OUT}/soak.csv" | tee "${OUT}/soak.log"
}

faults() {
  local users="${FAULT_USERS:?set FAULT_USERS to ~50% of the highest passing stage}"
  for p in limited chaos default; do
    echo "== faults: llmsim profile ${p}, ${users} users"
    profile "{\"name\":\"${p}\"}"
    "${TS[@]}" run "${COMMON[@]}" -stages "${users}" -ramp 2m -hold 10m -think 5s..30s -stop-on-fail=false \
      -csv "${OUT}/faults-${p}.csv" | tee "${OUT}/faults-${p}.log" || true
  done
}

start_samplers
case "${1:-all}" in
  smoke)  smoke ;;
  seed)   seed ;;
  stages) stages ;;
  burst)  burst ;;
  soak)   soak ;;
  faults) faults ;;
  all)    smoke; seed; stages; burst ;;
  *) echo "usage: $0 smoke|seed|stages|burst|soak|faults|all"; exit 2 ;;
esac
echo "results in ${OUT}"
