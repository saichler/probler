#!/usr/bin/env bash
# Deploy probler into the KIND cluster made by kindctl
# (https://github.com/saichler/kindctl). The 3-node cluster, like the live one:
#   kindctl start probler 3 0 --port 2443
# gives every node its own vnet, inventory services and web UI (on localhost
# ports 2443, 2444, ...). `kindctl stop probler` deletes it.
set -e

CLUSTER_NAME="probler"

# Pin the target cluster instead of inheriting the ambient context. `kind
# create cluster` rewrites the global current-context, so whichever kind
# cluster was created last would otherwise own every kubectl call here --
# which is how one project's pods end up inside another's cluster.
KUBECTL=(kubectl --context "kind-${CLUSTER_NAME}")
# The services that run on every node.
PER_NODE="probler-vnet probler-logs probler-box probler-gpu probler-k8s probler-webui2 probler-log-agent probler-chat-users"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Simulated devices (l8opensim on the host) feed the network/GPU pipeline.
# SKIP_SIM=1 deploys without them.
if [ -z "${SKIP_SIM}" ]; then
  "${SCRIPT_DIR}/sim-start.sh"
fi

# The cluster is made beforehand with kindctl; this script only deploys into it.
if ! kind get clusters 2>/dev/null | grep -qx "${CLUSTER_NAME}"; then
  echo "KIND cluster '${CLUSTER_NAME}' does not exist. Create it first:"
  echo "  kindctl start ${CLUSTER_NAME} 3 0 --port 2443"
  exit 1
fi
# Per-node services get one replica for each node that runs pods.
NODES="$("${KUBECTL[@]}" get nodes -o jsonpath='{range .items[*]}{.metadata.name} {.spec.taints[*].effect}{"\n"}{end}' |
  grep -vc NoSchedule)"

# When the registry runs on this machine (/etc/hosts points its name at
# loopback), a node would look for it on itself: point the name at the host, as
# seen from the "kind" network.
REGISTRY_HOST="registry.layer-8.dev"
if getent ahostsv4 "${REGISTRY_HOST}" | grep -q '^127\.'; then
  GATEWAY="$(docker network inspect kind -f '{{range .IPAM.Config}}{{println .Gateway}}{{end}}' | grep -m1 -F .)"
  echo "Pointing ${REGISTRY_HOST} at ${GATEWAY} on every node..."
  # /etc/hosts is a mount in a node, so it is rewritten in place.
  for node in $(kind get nodes --name "${CLUSTER_NAME}" | grep -v external-load-balancer); do
    docker exec "${node}" sh -c "sed 's/ ${REGISTRY_HOST}\b//' /etc/hosts | grep -v '^${GATEWAY}\b' >/tmp/hosts; echo '${GATEWAY} ${REGISTRY_HOST}' >>/tmp/hosts; cat /tmp/hosts >/etc/hosts"
  done
fi

# Phase boundaries come from the manifest itself (not fixed line numbers, which
# break on every edit): phase 1 ends before the parser, phase 2 before the
# admission controller (its "# l8collector-admission" marker). Other
# ServiceAccounts (e.g. the chat router's) belong to phase 2.
MANIFEST="$(mktemp)"
trap 'rm -f "${MANIFEST}"' EXIT
awk -v nodes="${NODES}" -v list="${PER_NODE}" '
  BEGIN { split(list, names, " "); for (i in names) each[names[i]] = 1 }
  /^  serviceName: / { current = $2 }
  /^  replicas: / && (current in each) { print "  replicas: " nodes; next }
  { print }' "${SCRIPT_DIR}/probler-kind.yaml" > "${MANIFEST}"
PHASE1_END=$(( $(grep -n '^# probler-parser' "${MANIFEST}" | head -1 | cut -d: -f1) - 1 ))
PHASE2_END=$(( $(grep -n '^# l8collector-admission' "${MANIFEST}" | head -1 | cut -d: -f1) - 1 ))

echo "Phase 1: Deploying namespace + vnet + logs-vnet..."
head -n "${PHASE1_END}" "${MANIFEST}" | "${KUBECTL[@]}" apply -f -

echo "Waiting for probler-vnet to be Ready..."
"${KUBECTL[@]}" -n probler rollout status statefulset/probler-vnet --timeout=120s
echo "Waiting for probler-logs to be Ready..."
"${KUBECTL[@]}" -n probler rollout status statefulset/probler-logs --timeout=120s

# llmsim (the LLM simulator on the host) serves HTTPS with its own CA: give it
# to the chat agent (LLM_EXTRA_CA_FILE) when llmsim has made one.
LLMSIM_CA="${LLMSIM_CA:-${SCRIPT_DIR}/../../l8opensim/go/llmsim/certs/llmsim-ca.crt}"
if [ -f "${LLMSIM_CA}" ]; then
  echo "Trusting the llmsim CA ${LLMSIM_CA} in the chat agent..."
  "${KUBECTL[@]}" -n probler create configmap llmsim-ca --from-file=llmsim-ca.crt="${LLMSIM_CA}" \
    --dry-run=client -o yaml | "${KUBECTL[@]}" apply -f -
fi

echo "Phase 2: Deploying core services..."
head -n "${PHASE2_END}" "${MANIFEST}" | "${KUBECTL[@]}" apply -f -

echo "Waiting for all core services to be Ready..."
for sts in probler-parser probler-collector probler-box probler-gpu probler-k8s \
           probler-orm probler-alarms probler-webui2 probler-log-agent probler-topo \
           probler-chat-orm probler-chat probler-chat-router probler-chat-users probler-chat-agent; do
  echo "  Waiting for ${sts}..."
  "${KUBECTL[@]}" -n probler rollout status statefulset/"${sts}" --timeout=180s
done

echo "Phase 3: Deploying admission controller..."
"${KUBECTL[@]}" apply -f "${MANIFEST}"

if [ -z "${SKIP_SIM}" ]; then
  echo "Allowing KIND -> l8opensim forwarding..."
  "${SCRIPT_DIR}/sim-route-kind.sh"
fi

echo "Seeding targets and waiting for live data..."
"${SCRIPT_DIR}/seed-mocks.sh"

echo ""
echo "KIND cluster '${CLUSTER_NAME}' is up and probler is deployed."
echo "Run 'kubectl get pods -n probler' to check status."
echo "Run './sim-stop.sh' and 'kindctl stop ${CLUSTER_NAME}' to tear down."
