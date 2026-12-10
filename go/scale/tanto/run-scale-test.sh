#!/usr/bin/env bash
# Runs the Tanto scale test phases of plans/tanto-scale-test.md against the
# kind deployment. Each phase can run alone: ./run-scale-test.sh <phase>
#   smoke | seed | stages | burst | soak | faults | all | clean-chat
# stages, burst, soak and faults start from an empty chat database (clean_chat).
# Results go to results/<timestamp>/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LLMSIM="${LLMSIM:-https://localhost:9080}"           # llmsim as seen from this host (HTTPS, like a real LLM)
LLMSIM_CA="${LLMSIM_CA:-${SCRIPT_DIR}/../../../../l8opensim/go/llmsim/certs/llmsim-ca.crt}"
LLMSIM_FROM_POD="${LLMSIM_FROM_POD:-https://172.18.0.1:9080}"  # llmsim as seen from the pods
WEB="${WEB:-https://localhost:2443}"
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
COMMON=(-base "${WEB}" -state "${STATE}" -n "${N}" -chats "${CHATS:-5}" -catalog "${CATALOG}" -admin-user "${ADMIN_USER}" -admin-pass "${ADMIN_PASS}")

# Background samplers: pod CPU/memory and llmsim stats every 30s.
start_samplers() {
  ( while true; do
      echo "=== $(date +%T)"; kubectl --context "${KCTX}" -n probler top pods --no-headers 2>/dev/null || true
      sleep 30
    done ) > "${OUT}/kubectl-top.log" 2>&1 &
  SAMPLERS=($!)
  ( while true; do
      echo "{\"time\":\"$(date +%T)\",\"stats\":$(sim -m5 "${LLMSIM}/sim/stats" || echo null)}"
      sleep 30
    done ) > "${OUT}/llmsim-stats.jsonl" 2>&1 &
  SAMPLERS+=($!)
}
stop_samplers() {
  for p in "${SAMPLERS[@]:-}"; do kill "$p" 2>/dev/null || true; done
  kubectl --context "${KCTX}" -n probler get pods -o wide > "${OUT}/pods-end.txt" 2>&1 || true
}
trap stop_samplers EXIT

sim() { curl -s --cacert "${LLMSIM_CA}" "$@"; }
profile() { sim -X PUT "${LLMSIM}/sim/profile" -d "$1"; echo; }

# llm_providers points the cluster's llmsim LLM providers at ${LLMSIM_FROM_POD}
# through the providers API, whatever probler.json the images were built with.
llm_providers() {
  local tok
  tok=$(curl -sk -X POST "${WEB}/auth" -d "{\"user\":\"${ADMIN_USER}\",\"pass\":\"${ADMIN_PASS}\"}" |
    python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
  curl -sk -H "Authorization: Bearer ${tok}" \
    "${WEB}/probler/79/LlmProv?body=$(python3 -c 'import urllib.parse;print(urllib.parse.quote("{\"text\":\"select * from L8LlmProvider\"}"))')" |
    python3 -c '
import sys, json
for p in json.load(sys.stdin).get("list", []):
    if p.get("providerId", "").startswith("llmsim"):
        p["baseUrl"] = sys.argv[1] + "/v1"
        print(json.dumps(p))' "${LLMSIM_FROM_POD}" |
    while read -r p; do
      curl -sk -f -o /dev/null -X PUT -H "Authorization: Bearer ${tok}" -H "Content-Type: application/json" \
        "${WEB}/probler/79/LlmProv" -d "$p" || { echo "cannot update LLM provider: $p"; exit 1; }
      echo "LLM provider -> $(echo "$p" | python3 -c 'import sys,json;p=json.load(sys.stdin);print(p["providerId"], p["baseUrl"])')"
    done
}

# clean_chat empties the chat database before a test, so every test starts
# from no conversations and its conversations spread over every chat pod:
# stops the chat workloads (all but chat-orm), truncates every table of each
# chat-orm replica's database, starts them again (the chat routers wait for
# every chat pod), and drops the saved conversations from the state file, so
# prepare creates new ones. CLEAN_CHAT=0 keeps the database.
CHAT_SETS=(probler-chat-router probler-chat probler-chat-agent probler-chat-users)
clean_chat() {
  [ "${CLEAN_CHAT:-1}" = 0 ] && { echo "== chat database kept (CLEAN_CHAT=0)"; return; }
  echo "== clean the chat database"
  local k=(kubectl --context "${KCTX}" -n probler) s replicas=()
  for s in "${CHAT_SETS[@]}"; do
    replicas+=("$("${k[@]}" get sts "$s" -o jsonpath='{.spec.replicas}')")
    "${k[@]}" scale sts "$s" --replicas=0 >/dev/null
  done
  for s in "${CHAT_SETS[@]}"; do
    "${k[@]}" wait --for=delete pod -l "app=$s" --timeout=300s >/dev/null 2>&1 || true
  done
  local p
  for p in $("${k[@]}" get pods -l app=probler-chat-orm -o name); do
    "${k[@]}" exec "$p" -c probler-chat-orm -- su postgres -c '
      for db in $(psql -Atc "select datname from pg_database where datname like '"'"'%chat%'"'"'"); do
        t=$(psql -d "$db" -Atc "select string_agg(quote_ident(tablename), '"'"','"'"') from pg_tables where schemaname=current_schema()")
        [ -n "$t" ] && psql -d "$db" -qc "truncate table $t cascade" && echo "  $db: truncated $t"
      done'
  done
  local i
  for i in 3 2 1 0; do
    "${k[@]}" scale sts "${CHAT_SETS[$i]}" --replicas="${replicas[$i]}" >/dev/null
  done
  for s in "${CHAT_SETS[@]}"; do
    "${k[@]}" rollout status sts "$s" --timeout=600s >/dev/null
  done
  echo "  chat workloads are up"
  [ -f "${STATE}" ] && python3 - "${STATE}" <<'PY'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
users = st.get("users", st) if isinstance(st, dict) else st
n = 0
for u in (users.values() if isinstance(users, dict) else users):
    if isinstance(u, dict) and (u.pop("conv", None) is not None) | (u.pop("convs", None) is not None):
        n += 1
json.dump(st, open(p, "w"))
print("  state: dropped the conversations of", n, "users")
PY
}

# fresh starts a test from an empty chat database: new conversations, prepared.
fresh() {
  clean_chat
  "${TS[@]}" login "${COMMON[@]}" -concurrency 50 | tee "${OUT}/login.log"
  "${TS[@]}" prepare "${COMMON[@]}" -concurrency 50 | tee "${OUT}/prepare.log"
}

smoke() {
  echo "== smoke: llmsim, then one user, one turn"
  sim -f "${LLMSIM}/health"; echo
  kubectl --context "${KCTX}" -n probler exec probler-chat-agent-0 -- \
    sh -c 'wget -qO- -T5 --no-check-certificate "$0/health" || curl -sk -m5 "$0/health"' "${LLMSIM_FROM_POD}" || {
      echo "chat-agent cannot reach llmsim"; exit 1; }
  echo
  llm_providers
  "${TS[@]}" seed-users "${COMMON[@]}" -n 1
  "${TS[@]}" login "${COMMON[@]}" -n 1
  "${TS[@]}" prepare "${COMMON[@]}" -n 1
  "${TS[@]}" run "${COMMON[@]}" -n 1 -stages 1 -ramp 1s -hold 60s -think 5s..10s -csv "${OUT}/smoke.csv" | tee "${OUT}/smoke.log"
}

seed() {
  echo "== seed ${N} users"
  llm_providers | tee "${OUT}/llm-providers.log"
  "${TS[@]}" seed-users "${COMMON[@]}" -concurrency 50 | tee "${OUT}/seed-users.log"
  "${TS[@]}" count-users "${COMMON[@]}" | tee "${OUT}/count-users.log"
  "${TS[@]}" login "${COMMON[@]}" -concurrency 50 | tee "${OUT}/login.log"
  "${TS[@]}" prepare "${COMMON[@]}" -concurrency 50 | tee "${OUT}/prepare.log"
}

stages() {
  fresh
  echo "== stages ${STAGES}"
  profile '{"name":"default"}'
  "${TS[@]}" run "${COMMON[@]}" -stages "${STAGES}" -ramp "${RAMP}" -hold "${HOLD}" -think "${THINK:-5s..30s}" ${PARALLEL:+-parallel-chats} \
    -csv "${OUT}/stages.csv" | tee "${OUT}/stages.log"
}

burst() {
  fresh
  echo "== burst: ${N} users, 0-2s think, 2 minutes"
  profile '{"name":"default"}'
  "${TS[@]}" run "${COMMON[@]}" -stages "${N}" -ramp 1m -hold 2m -think 0s..2s -stop-on-fail=false \
    -csv "${OUT}/burst.csv" | tee "${OUT}/burst.log"
}

soak() {
  local users="${SOAK_USERS:?set SOAK_USERS to the highest passing stage}"
  fresh
  echo "== soak: ${users} users for ${SOAK_HOLD:-2h}"
  profile '{"name":"default"}'
  "${TS[@]}" run "${COMMON[@]}" -stages "${users}" -ramp "${RAMP}" -hold "${SOAK_HOLD:-2h}" -think 5s..30s \
    -stop-on-fail=false -csv "${OUT}/soak.csv" | tee "${OUT}/soak.log"
}

faults() {
  local users="${FAULT_USERS:?set FAULT_USERS to ~50% of the highest passing stage}"
  fresh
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
  clean-chat) clean_chat ;;
  all)    smoke; seed; stages; burst ;;
  *) echo "usage: $0 smoke|seed|stages|burst|soak|faults|all|clean-chat"; exit 2 ;;
esac
echo "results in ${OUT}"
