# Collector crash recovery: aggregated target starts every 3 minutes

**Status: the code of phases 1-3 is done and pushed, and the images are built and pushed. Not deployed to a live cluster.**

- Phase 4: the vendor folder is not updated. It must be updated together with the `/var/loader.so` plugin, and affects only the local demo.
- Phase 5: the specs are written: E1-E6 and E8 in `04-collector-recovery`, the Targets page actions in `05-target-actions` (desktop and
  mobile), E7 in `06-vnet-restart`. The interval is configurable with `TARGETS_SYNC_INTERVAL` on `probler-orm` (3 minutes by default, 10s in KIND).
- Phase 6: on 2026-12-25 every `npm test` spec passed, five of them in a rerun on a new cluster. E1-E6 passed in one run and E7 in another, with
  the 3-minute interval, on earlier images. **Open:** E8 never passed in
  a full run, and there is no complete run of the stack specs with the 10-second interval; it was stopped before the end.
- Known limits: after scaling collectors down, the targets of the removed replicas wait until the Targets service restarts. After a vnet
  restart the services are not announced again, so the web API and the parser are unreachable by name until each service restarts (l8services).

## 1. Goal

When a collector crashes, its targets are polled again without anyone touching them.

1. Targets aggregates the target starts of each collector into **one message**.
2. It sends that message to the collector **every 3 minutes**.
3. The collector handles it **idempotently**: a target that is already started is not started again.
4. Collectors are a **StatefulSet**, so a crashed collector comes back as the same replica, gets the same message and
   restarts its polling.

**Recovery time:** pod restart + up to 3 minutes.

## 2. What is wrong today

| # | Gap | Where |
|---|---|---|
| G1 | A start is sent once. After a crash the target stays `Up` in the DB and nobody polls it | `l8pollaris` `TargetCallback.After`, `startStopAll`, `InitTargets` |
| G2 | Nothing remembers which collector has which target. A restarted collector has a new UUID | same |
| G3 | "Start all" selects only `State=0` or `Down`, so it cannot recover targets that are already `Up` | `StartStopTargets.go` |
| G4 | With no collector available, `RoundRobin.Next()` indexes an empty list and panics in the process that runs Targets | `InitTargets.go`, `StartStopTargets.go` |
| G5 | A second start of the same target runs a second `collect()` goroutine, so it is polled twice | `l8collector` `startPolling` ignores that the host collector exists |
| G6 | The collector's `Post` reads only one `L8PTarget`; it does not handle a list | `CollectorService.Post` |
| G7 | `InitTargets` multicasts Down for every target, then Up. Every restart of the Targets service reports all devices down and restarts all polling | `InitTargets.go`, `HostCollector.stop` -> `sendDeviceDown` |
| G8 | Both bulk paths use the first target's collector service for all targets, but `Links.Collector` returns `AdCon` for `K8sC` | `InitTargets.go`, `StartStopTargets.go` |
| G9 | The collector does not publish a replica number | `prob/collector/main.go` |
| G10 | The collector is a `Deployment` in gke and local | `k8s/probler-gke.yaml`, `k8s/probler-local.yaml` |
| G11 | sharon-k8s has 3 collector StatefulSets, so replica numbers 0-3 repeat | `k8s/probler-sharon-k8s.yaml` |
| G12 | `stop()` sets fields to nil while `collect()` may still use them, which can panic the process | `HostCollector.go` |
| G13 | Deleting a target does not stop its polling | `OrmService.Delete` does not call the callback |
| G14 | A collector does not show what it polls: its log level is errors only and its `Get` returns nothing | `prob/collector/main.go`, `CollectorService` |
| G15 | No end-to-end test covers a collector crash | `e2e/tests/stack` has only chat specs |

## 3. Design

### 3.1 Collector identity
The identity is the **replica number**, not the UUID. The collector calls the existing
`health.SetReplicaFromHostname` before it connects, like chat and chat-orm do: `probler-collector-3` -> `3`. The node
already publishes it in its health record (`L8Health.replica`). If the hostname has no number, the collector does not start.

Targets finds the current UUID of replica 3 from health each time it sends. A participant without a replica number gets
no targets, and an error is logged. There is no fallback to UUIDs.

### 3.2 Assigning targets
**Where this runs:** in the Targets service (`l8pollaris`), not in the ORM layer. In probler that service is activated by
`prob/orm/main.go`, so it runs inside the `probler-orm` pod, next to its Postgres. This plan does not change that.

The Targets leader keeps an in-memory map `target -> replica`, per collector service and area. On each sync:

1. Read all `Up` targets with one query without a `limit`. If the read fails, log it and send nothing in this cycle.
2. Group them by `Links.Collector(target.LinksId)` (G8).
3. Keep each target on its current replica, unless that replica now has more than its even share.
4. Give the other targets, sorted by ID, to the replicas with the fewest targets.

A replica that is down **keeps its targets**, however long it is down. The StatefulSet brings it back and it gets them again. The even share matters at cluster
start: if only 1 of 12 collectors is up on the first sync, targets spread out as the others join.

**Targets asks before it assigns.** When the Targets service starts, and whenever a collector appears or reappears, it asks that
collector which targets it is running (`GET`) and puts the answer in the map. So a restart of Targets keeps every target
where it is. A collector that is in health but does not answer gets nothing, and no new assignments are made in that
service, until it answers. If two collectors report the same target, one of them is told to release it.

**Moving a target:** ask the old collector to release it, wait for its reply, and only then start it on the new one. With no
reply, the target stays where it is. So a move never polls a target twice.

### 3.3 The message
- One `L8PTargetList` (existing type, no proto change) per replica, sent by `Unicast` + `POST` to its current UUID.
- It holds **all** the `Up` targets of that replica, not only the changes, so a restarted collector gets everything.
- **It only starts targets. A target that is missing from it is not touched.**
- A replica that is down is skipped, with a warning, until the next cycle.
- A replica with no targets gets no message.
- Size: at a guess of 300 bytes per target, 30,000 targets on 12 collectors is about 750 KB per message. The limit is 100 MB.

### 3.4 When it is sent
| Trigger | Sent |
|---|---|
| Every 3 minutes | to all collectors |
| Targets service start | after the same 30-second wait as today, without the Down multicast (G7) |
| A target is added or set to `Up`, or "Start all" | about 5 seconds later, so many starts become one message per collector |

One goroutine does all of this. Down stays an immediate multicast. It shares a lock with the sync, so a list read before
a stop is never sent after it.

### 3.5 The collector
| Message | What the collector does |
|---|---|
| `POST` list | Starts each target that is not running. Does nothing for the others. **Never stops anything** |
| `DELETE` list | Releases exactly the targets named in it, without reporting the devices down, and replies. Used only for moves |
| `GET` | Replies with the IDs of the targets it is running |
| `POST` one target with Down | Stops it and reports the device down, like today |
| `POST` one target with Up | Starts it if it is not running (`adcon`, tests) |

One lock covers all of them. **Polling stops only when a message names that target.** A short, empty or wrong list
cannot stop polling.

## 4. Manifests

| Manifest | Today | Change |
|---|---|---|
| kind, baremetal | StatefulSet | None |
| gke, local | Deployment, 12 | StatefulSet, 12, with `serviceName`. Same volumes |
| gke, local: `l8collector-admission` | Deployment, 1 | StatefulSet, 1, with `serviceName`. `K8sC` targets of the database go to it, so it needs a replica number too. The usual Kubernetes targets are not in the database: adcon starts them itself |
| sharon-k8s | 3 StatefulSets (6 + 4 + 2) | Keep them and their node placement. Set `spec.ordinals.start` to 0, 6 and 10, so numbers are 0-11. Needs Kubernetes 1.27+ |

`imagePullPolicy: Always` stays on every container.

**Upgrade:** applying the new gke/local manifest does not remove the old `Deployment`. The same goes for `l8collector-admission`. They must be deleted once by hand,
otherwise both run. In sharon-k8s, medium and small pods get new names, so they also get new volumes.

## 5. Impact

| Repo | Change |
|---|---|
| l8pollaris | Sync loop; round robin removed from the Targets service |
| l8collector | Start list, idempotent start, release, reporting what is running |
| probler | Collector and adcon `main.go`, `run-demo.sh`, 3 manifests, vendor update |
| l8bus, l8types, l8orm, l8utils | None |

**Other projects:** l8stocks, l8vendingmachine and l8rubi also use these libraries. When they update l8pollaris, their
collectors must call `SetReplicaFromHostname` and be a StatefulSet, or they get no targets. Today l8stocks (gke, local) and
l8vendingmachine (gke, `vend-collector.yaml`) use DaemonSets, and l8rubi uses a Deployment. They are unaffected until they update.

**Platforms:** no UI, API or proto change on desktop or mobile. Both are tested in phase 6.

**Duplicate code:** `InitTargets`, `startStopAll` and `After` each send starts themselves today. All three will use the
one sync, so the duplicate paging and round robin code is removed.

## 6. Traceability

| Gap | Platform | Phase |
|---|---|---|
| G5, G6, G12 | Backend | 1 |
| G1, G2, G3, G4, G7, G8 | Backend | 2 |
| G13 | Backend | Deferred: `OrmService.Delete` does not call the Targets callback, so it needs its own change in l8orm. Until then, set a target Down before deleting it, like today |
| G9, G10, G11 | Backend / k8s | 3 |
| Other projects | Backend | Deferred: when each one updates l8pollaris |
| G14: collectors do not show what they poll, so a test cannot see a missing or duplicate start | Backend | 1 |
| G15: no automated end-to-end test covers a collector crash | Backend / e2e | 5 |
| Targets page still works | Desktop | 6 |
| Targets page still works | Mobile | 6 |

## 7. Phases

### Phase 1: l8collector
- New `TargetAssignment.go`: handle `L8PTargetList` by the rules in 3.5. Register the type in `Activate`.
- `Get` and `Delete`, which return nil today: report the running targets, and release the named ones (3.5).
- `startPolling`: do nothing if the host collector exists. One lock covers start, stop and list handling.
- `HostCollector`: split `stop()` into a stop that reports the device down and a release that does not; make `collect()`
  safe when stopped at any point (G12).
- Print one line to stdout, whatever the log level, for each event below (G14). The end-to-end tests read them with
  `kubectl logs`, so no new API is needed:
  - `[COLLECTOR-LIST]` a list arrived, with its number of targets
  - `[COLLECTOR-START]` a target started
  - `[COLLECTOR-POLLED]` first successful poll of a started target
  - `[COLLECTOR-STOP]` a target stopped, with the reason `down` or `released`
- Tests, run with `-race`, through the service API: the same list twice starts each job once; **a shorter list and an
  empty list stop nothing**; a release stops only the named targets, with no device-down job; `GET` matches what is running; Down
  still reports down.

### Phase 2: l8pollaris
- New `TargetSync.go`: the loop, asking collectors, assignment, moves and sending. Interval in a package variable, 3 minutes by default, so tests can shorten it.
- `InitTargets`: keep loading the known addresses for all targets, then start the loop. Remove the Down multicast.
- `After` and `startStopAll`: save the state, then ask for a sync instead of sending starts. "Start all" always asks for a sync,
  even when no row changed (G3).
- Only the Targets leader syncs, checked on every cycle.
- Tests, through the Targets service with several collectors: one message per collector; same replica with a new UUID
  gets the same targets; no collectors means no panic and a later start; a late collector gets its share, and no
  target runs on two collectors during the move; a collector that does not answer loses nothing; a Targets restart moves nothing; `K8sC` targets go to `AdCon`.

### Phase 3: probler
- `prob/collector/main.go`: call `SetReplicaFromHostname` before `nic.Start()`, and exit with an error if it fails.
- `prob/adcon/main.go`: the same.
- `run-demo.sh` starts the collector with `local`, which makes it replica 0, because the demo has no StatefulSet.
- The manifest changes in section 4.
- Check that the sharon-k8s cluster runs Kubernetes 1.27 or later before changing its manifest.

### Phase 4: Push and update
Order matters: **collectors must run the new code before the Targets service** (the `probler-orm` pod), because an old
collector cannot handle a list.
1. Sharon reviews and pushes l8collector and l8pollaris.
2. Update the vendor folder in probler, rebuild the collector, adcon and `probler-orm` images.
3. Deploy collectors and adcon, then `probler-orm`.

### Phase 5: Automated end-to-end tests
New `e2e/tests/stack/04-collector-recovery.spec.ts`, with a `fixtures/collectors.ts` helper that reads the lines from phase 1.
It runs with `npm run test:stack` on KIND: real pods, the real database, the l8opensim devices, and the web API for every
target change. It reuses `fixtures/kube.ts` and `fixtures/targets.ts`.

Setup: scale collectors to 3. Teardown, also after a failure: restore the replica count and the targets' states.

| # | Test | Passes when |
|---|---|---|
| E1 | Normal state | Every `Up` target is polled by exactly one collector, and the targets are spread evenly |
| E2 | **Crash one collector** | The same replica returns, starts the same targets and **polls** each one, within 4 minutes of being ready. The other collectors start nothing |
| E3 | Idempotent | After 3 more lists on each collector, there is no new start |
| E4 | No collectors: scale to 0, start all, scale back to 3 | The `probler-orm` pod does not restart, every target is polled once, and the devices show as up in the inventory |
| E5 | Restart the Targets service (the `probler-orm` pod) | No target is stopped, released or started again |
| E6 | Stop one target, then stop all | Polling stops and does not return in the next 2 lists, or 2 intervals when all are stopped, because then no list is sent |
| E7 | Reconnect: restart the vnet pod, so every collector reconnects with the same UUID | All 3 collectors are back in health with their replica number, and after at least 4 more lists every target is still polled by exactly one collector |
| E8 | Kubernetes targets of adcon | None are stopped or started again during E1-E7 |

- Tests wait for events in the logs, not for fixed times (`npm run lint:sleep` must pass).
- They wait for the real lists, at the interval that is deployed (10 seconds in KIND). They crash pods, so they stay out of `npm test`.
- **Prove the test works:** run E2 first with the new collector and the **old `probler-orm` image**, which sends no lists. It must fail because
  the crashed collector's targets do not start again. With the old collector it would fail only because the log lines are missing.
- Add the spec to the stack line in `e2e/README.md`.

### Phase 6: Final verification
- [ ] `npm run test:stack` passes with the new spec, E1-E8.
- [ ] `npm test` passes: the existing desktop and mobile specs.
- [ ] Desktop: by hand on the Targets page, start, stop, start all and stop all.
- [ ] Mobile: the same actions, where the mobile Targets page has them.
- [ ] gke, local and sharon-k8s manifests pass `kubectl apply --dry-run=server`. The end-to-end tests cover only the KIND manifest.

The plan is not done until every item passes.

## 8. Limits

1. Changing the address or credentials of an `Up` target takes effect only after Down and Up, like today.
2. If a Down message is lost, polling continues until Down is sent again, like today.
3. Hangs are not covered. A collector that is stuck but alive reports its targets as running and is not restarted.
4. Targets is the controller. While it is down, a collector that crashes may not work until Targets is back. This is accepted.
5. Losing a whole node is not tested, because KIND has one node.
