# Elected leader routing: the leader tells the vnet that it is the leader

**Status: design by Sharon. Implemented, pushed, and all 18 images are built and pushed. Not deployed to the live cluster.
L1-L3 pass. In `npm test`, 329 tests pass and 3 fail, because they need the TEST security image (see phase 6).**

## 1. Problem
Each vnet picks the earliest service instance it knows as the leader. `l8services` elects a leader, but never tells the vnet. So the vnets can
send "to leader" messages to different instances.

## 2. Design
1. `l8services` sends the vnet "the service exists here", like today.
2. The vnet uses the earliest instance as the default leader, like today.
3. Every time the leader changes in `l8services`, including the first election, the new leader sends the vnet "the service exists here" with
   `leader` = true.
4. The vnet replaces its current leader, the default or an earlier elected one, with the new one.

## 3. Changes

| Repo | Change |
|---|---|
| l8types | `L8ServiceData` in `system.proto`: new field `bool leader = 4`. Regenerate the bindings with `proto/make-bindings.sh` |
| l8services | `ServiceLeaderElection.go`: every time the leader changes, the new leader sends the `Service_Add` message with `leader` = true |
| l8bus | `vnet/Services.go`: `addService` keeps the elected leader, and `serviceFor` uses it for `M_Leader` |
| probler | No code change. Rebuild the images |

## 4. Duplication audit

Nothing is copied. The 3-node cluster and its tests reuse what exists:

| Needed | Reuse |
|---|---|
| 3-node KIND cluster | `k8s/kind-start.sh` gets a node count, 1 by default. No second script |
| Services on every node | The same `k8s/probler-kind.yaml`. No second manifest |
| Checks in the UI of each node | The existing page objects and specs in `e2e/`, run against each node with `PROBLER_BASE_URL` |

## 5. End-to-end testing

The tests run the whole system on a **3-node KIND cluster**, set up like the live cluster: every node has its own vnet, `probler-box`,
`probler-gpu` and web UI. In KIND these are StatefulSets with 3 replicas and pod anti-affinity on the host name. The web UI of each node has its own port on
`localhost`. The targets are the l8opensim devices, polled by the real collectors. Playwright checks the result in the UI of **each of the 3
nodes**, on **desktop and mobile**.

| # | Test | Passes when |
|---|---|---|
| L1 | **First election:** all the vnets and services start at the same time, then the web UIs. Three times, because the split depends on timing | Network Devices and GPUs show every device, in the UI of each node |
| L2 | **Same leader everywhere:** read the inventory through each node | All 3 nodes return the same full list of devices |
| L3 | **Leader change:** crash the `probler-box` pods one after the other, so the leader is one of them. The same for `probler-gpu` | After each crash, the UI of each node shows every device again |

- **Prove the tests work:** L1 and L2 run first with today's images, and must fail because devices are missing. Then they run with the new
  images, and must pass.
- L1-L3 run with one command, `npm run test:leader`, which also creates the 3-node cluster.
- The tests wait for events, not fixed times: `npm run lint:sleep` must pass.

## 6. Phases

### Phase 1: The tests, on today's images
- `k8s/kind-start.sh` and `k8s/probler-kind.yaml`: the 3-node cluster. With 1 node, everything stays as it is today.
- `e2e/`: L1-L3, desktop and mobile, and `npm run test:leader`.
- Run L1 and L2. They must fail.

### Phase 2: l8types
- Add the field to `system.proto`, run `proto/make-bindings.sh`, and check that `go build ./...` passes.

### Phase 3: l8services
- The new leader sends the message every time the leader changes.

### Phase 4: l8bus
- The vnet replaces its current leader with the one in the message.

### Phase 5: Push and build
Image builds take the code from GitHub, so the order matters:
1. Push l8types, then l8services and l8bus.
2. Build and push all the probler images with `go/build-all-images.sh`.

### Phase 6: Final verification
- [x] L1-L3 pass with the new images, on desktop and mobile.
- [x] Through each of the 3 nodes, on desktop and mobile: open Network Devices and GPUs, the data loads, and a click on a row opens its details
      with every tab.
- [ ] `npm test`, the whole existing desktop and mobile suite, passes with the new images. 329 pass. 3 fail and 5 more in the same group do
      not run: they log in as `admin`, which needs the TEST security image (no TFA). The probler `build.sh` scripts always push, and a TEST
      image must never be pushed.

The plan is done only when all of these have passed.

## 7. Traceability

| # | Section | Gap / action item | Platform | Phase |
|---|---|---|---|---|
| 1 | l8types | The message cannot say that the instance is the leader | Backend | 2 |
| 2 | l8services | The vnet is not told when the leader changes | Backend | 3 |
| 3 | l8bus | The vnet does not use the elected leader | Backend | 4 |
| 4 | Images | The vnets and services must run the new code | Backend | 5 |
| 5 | KIND | The split needs 3 nodes to show | Test setup | 1 |
| 6 | Network Devices | Devices are missing | Desktop | 1 (test), 6 (verified) |
| 7 | Network Devices | Devices are missing | Mobile | 1 (test), 6 (verified) |
| 8 | GPUs | GPU servers can be missing for the same reason | Desktop | 1 (test), 6 (verified) |
| 9 | GPUs | GPU servers can be missing for the same reason | Mobile | 1 (test), 6 (verified) |
