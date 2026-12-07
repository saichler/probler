#!/usr/bin/env bash
# Deploys llmsim.yaml with the llmsim CA of l8opensim/go/llmsim/certs.
#   KUBE_CONTEXT=... LLMSIM_LATENCY=1s ./llmsim-deploy.sh      (down: ./llmsim-deploy.sh down)
set -e
cd "$(dirname "$0")"
KUBE_CONTEXT="${KUBE_CONTEXT:-$(kubectl config current-context)}"
K=(kubectl --context "${KUBE_CONTEXT}")
if [ "$1" = "down" ]; then "${K[@]}" delete namespace llmsim --ignore-not-found; exit 0; fi
CERTS="${LLMSIM_CERTS:-../../l8opensim/go/llmsim/certs}"
"${K[@]}" apply -f - <<<"apiVersion: v1
kind: Namespace
metadata:
  name: llmsim"
"${K[@]}" -n llmsim create secret generic llmsim-ca --from-file="${CERTS}/llmsim-ca.crt" --from-file="${CERTS}/llmsim-ca.key" \
  --dry-run=client -o yaml | "${K[@]}" apply -f -
sed "s/\${LLMSIM_LATENCY}/${LLMSIM_LATENCY:-1s}/" llmsim.yaml | "${K[@]}" apply -f -
"${K[@]}" -n llmsim rollout restart deploy/llmsim
"${K[@]}" -n llmsim rollout status deploy/llmsim --timeout=180s
