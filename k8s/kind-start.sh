#!/usr/bin/env bash
set -e

CLUSTER_NAME="probler"

# Pin the target cluster instead of inheriting the ambient context. `kind
# create cluster` rewrites the global current-context, so whichever kind
# cluster was created last would otherwise own every kubectl call here --
# which is how one project's pods end up inside another's cluster.
KUBECTL=(kubectl --context "kind-${CLUSTER_NAME}")
KIND_CONFIG="kind-cluster.yaml"
# The default, 3 nodes, is a cluster like the live one: every node has its own vnet, inventory
# services and web UI (on localhost ports 2443, 2444, ...).
NODES="${NODES:-3}"
case "${NODES}" in [1-9]) ;; *) echo "NODES=${NODES}: expected 1 to 9"; exit 1 ;; esac
# The services that run on every node.
PER_NODE="probler-vnet probler-logs probler-box probler-gpu probler-k8s probler-webui2 probler-log-agent probler-chat-users"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Install KIND if not present
if ! command -v kind &>/dev/null; then
  echo "kind not found — installing..."
  if [[ "$(uname)" == "Darwin" ]]; then
    brew install kind
  else
    curl -Lo ./kind https://kind.sigs.k8s.io/dl/latest/kind-linux-amd64
    chmod +x ./kind
    sudo mv ./kind /usr/local/bin/kind
  fi
  echo "kind installed: $(kind version)"
fi

# Simulated devices (l8opensim on the host) feed the network/GPU pipeline.
# SKIP_SIM=1 deploys without them.
if [ -z "${SKIP_SIM}" ]; then
  "${SCRIPT_DIR}/sim-start.sh"
fi

# Check if cluster already exists
if kind get clusters 2>/dev/null | grep -q "^${CLUSTER_NAME}$"; then
  echo "KIND cluster '${CLUSTER_NAME}' already exists."
  echo "Run ./kind-stop.sh first if you want to recreate it."
  exit 1
fi

# Write cluster config
cat > "${SCRIPT_DIR}/${KIND_CONFIG}" <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  # Single node: kind removes the control-plane NoSchedule taint itself on a
  # one-node cluster, so do NOT patch nodeRegistration.taints here -- setting
  # it empty makes kind's own `kubectl taint ... control-plane-` step fail with
  # `taint "node-role.kubernetes.io/control-plane" not found` and the create
  # aborts. The port mappings must live on this node because probler-kind.yaml
  # declares no hostPorts, so host access to 2443/4443 comes only from here.
  - role: control-plane
    extraPortMappings:
      - containerPort: 2443
        hostPort: 2443
        protocol: TCP
      - containerPort: 4443
        hostPort: 4443
        protocol: TCP
EOF
for ((n = 1; n < NODES; n++)); do
  cat >> "${SCRIPT_DIR}/${KIND_CONFIG}" <<EOF
  - role: worker
    extraPortMappings:
      - containerPort: 2443
        hostPort: $((2443 + n))
        protocol: TCP
EOF
done

echo "Creating KIND cluster '${CLUSTER_NAME}' (${NODES} node(s))..."
kind create cluster --name "${CLUSTER_NAME}" --config "${SCRIPT_DIR}/${KIND_CONFIG}"

echo "Waiting for nodes to be Ready..."
"${KUBECTL[@]}" wait --for=condition=Ready nodes --all --timeout=120s
if [ "${NODES}" -gt 1 ]; then
  # Only a one-node cluster has its control plane open for pods.
  "${KUBECTL[@]}" taint nodes "${CLUSTER_NAME}-control-plane" node-role.kubernetes.io/control-plane:NoSchedule-
  # The vnet reads the node's interfaces once, when it starts, to know which pods
  # are on its own node. A new KIND node has no pod interface yet, so add one.
  "${KUBECTL[@]}" get nodes -o jsonpath='{range .items[*]}{.metadata.name} {.spec.podCIDR}{"\n"}{end}' |
    while read -r node cidr; do
      docker exec "${node}" sh -c "ip link add podnet type bridge && ip addr add ${cidr%.*}.1/32 dev podnet && ip link set podnet up" </dev/null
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
echo "Run './kind-stop.sh' to tear down."
