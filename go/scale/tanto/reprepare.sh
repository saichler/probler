#!/usr/bin/env bash
# Drops the prepared conversations from the state file and prepares new ones.
# Needed after any chat pod restart: conversations created before it can no
# longer be read (see the results report).
set -euo pipefail
cd "$(dirname "$0")"
python3 - <<'PY'
import json
p="tanto-scale-state.json"
d=json.load(open(p))
for u in d["users"].values():
    u.pop("conv", None)
    u.pop("convs", None)
json.dump(d, open(p,"w"), indent=1)
PY
GOWORK=off go run . prepare -state tanto-scale-state.json -n "${N:-10000}" -admin-user admin -admin-pass 'abAdmin123!' "$@"
