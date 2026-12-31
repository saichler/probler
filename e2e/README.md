# Probler e2e suite (Playwright on KIND + l8opensim)

Real browser, real images, real data: Playwright drives the deployed web UI
(`app.html` and the real mobile bundle `m/app.html`) on a KIND cluster whose
collectors poll l8opensim simulated devices.

## Run

```bash
# 1. images -- only when code changed
#    a. the TEST security image (admin without TFA; never push it), from ../l8secure
(cd ../l8secure && ./build-images.sh probler amd64 test)
#    b. every probler image, built on top of it
go/build-all-images.sh

# 2. cluster, then simulators + deploy + seed (deploy-kind runs sim-start and seed-mocks)
kindctl start probler 3 0 --port 2443
k8s/deploy-kind.sh

# 3. tests
cd e2e
npm install
npx playwright install chromium    # once
npm run inventory                  # only after a *-config.js / nav config / shell change
npm test                           # desktop + mobile
npm run test:desktop | test:mobile | test:smoke
npm run test:stack                 # chat pod restart/crash/loss/rebalance, stored data, token; alone, ~2h
                                   # and collector crash recovery (04-collector-recovery)
npm run test:leader                # one leader on every node; creates its own 3-node cluster (kindctl stop probler first)
npm run lint:sleep && npm run lint:scratch

# 4. tear down
k8s/sim-stop.sh
kindctl stop probler
```

Overrides: `PROBLER_BASE_URL` (default `https://localhost:2443`), `PROBLER_USER`
/ `PROBLER_PASS` (operator / Oper123!), `PROBLER_READONLY_USER` / `_PASS`.

## Fix loop

Web assets and binaries are baked into the images:

```bash
go/build-all-images.sh
kubectl --context kind-probler -n probler delete pod probler-webui2-0
kubectl --context kind-probler -n probler wait --for=condition=Ready pod/probler-webui2-0 --timeout=120s
npx playwright test -g "<spec or title>"
```

The service Dockerfiles copy only `main.go` and resolve every other package
from GitHub, so a change outside a `main.go` must be pushed before a rebuild
picks it up.

## Layout

- `fixtures/` -- env, API client, worker-scoped sessions (`test.ts`), generated
  `inventory.json` (+ typed accessors), query recorder, globals check.
- `pages/` -- page objects (nav, tables, popups, mobile nav, probler sections).
- `drivers/` -- table/forms/CRUD drivers shared by specs.
- `tools/` -- `generate-inventory.js` loads both shells in a DOM stub and dumps
  the real module configs; it also reports any script that throws at load.
- `tests/desktop`, `tests/mobile`.

## Rules

- No fixed sleeps (`npm run lint:sleep`): wait on DOM/app state.
- One booted session per worker (`app`, `mobile`); `freshApp`/`freshMobile` only
  for boot/logout/theme specs.
- Clean up created data through the API in `afterEach`, keyed by a run code.
- Never assert exact counts on live data.
- Known gaps are `test.fail()` with a reason, never skipped.
- Scratch specs use a `zzz-` prefix and are never committed (`npm run lint:scratch`).
