# System > Logs: show the logs of every node

**Status: bugs 1 and 2 are done and accepted. Bug 3 is implemented and waits for your acceptance. Nothing else is implemented.**

| Bug | Title | Repo | Review |
|---|---|---|---|
| 1 | MapReduce in a vnet blocks itself | l8services, l8bus | [x] done: l8bus `5024ec5`, l8services `3caa4fe` |
| 2 | One failed answer crashes the log server | l8logfusion | [x] done: `b8fa598` |
| 3 | A restarted node is never connected again | l8bus | [ ] implemented: `b84703a` |
| 4 | Log servers do not all know each other | l8services | [ ] |
| 5 | The agent misses files created after it started | l8logfusion | [ ] |
| 6 | A log server restart wipes the stored logs | l8logfusion | [ ] |

## 1. Problem

On the 3-node cluster (2026-12-26), System > Logs first failed and then showed one node of three:

1. The first query timed out, and the log server of node1 crashed (23:12:32).
2. The second query was answered by node3 alone (`Merge Log files called with 1`).
3. Node1's log server restarted, but had no connection to the other two almost 4 minutes later.

The UI is not the cause. Desktop and mobile use the same `l8ui/sys/logs/l8logs.js` and send the correct query.

"Seen" below means observed on the cluster. "From the code" means the code explains what was seen, but it was not reproduced on its own yet.
Each bug gets a test that must fail before its fix.

## 2. The bugs

### Bug 1: MapReduce in a vnet blocks itself

**Bug.** This is a bug in the MapReduce framework, not in the logs: it affects any map-reduce service that runs in a vnet. A vnet handles its service
messages one at a time, with one worker (`processTasks` -> `vnetServiceRequest`). A map-reduce request holds that worker while it waits for the other
nodes. Their replies go into the same queue, behind the request that waits for them, so they are never read and the request times out.
*The timeout was seen. The reason is from the code.*

**Since when.** l8bus `7d0c050` (2026-02-25, "Serialize the vnet service requests"). Before it, each message had its own goroutine. The queue
protects the health data from concurrent updates, so it must stay.

**Fix, part 1: do not send a request to self** (Sharon). `l8services/go/services/manager/MapReduce.go`, `PeerRequest`: when the participant is this
node, serve the request with the local service from the resources, through the existing `Resources().Services().Handle()`. Only the other nodes get a
message.
- `Handle()` runs the security check (`CanDoAction`), so it is not skipped and no new check is needed (SecurityRules).
- If the local service is not found, `Handle()` returns an error, and that error is the answer of this node. It is not left out
  (FailFastNoSilentFallback).

**Fix, part 2: do not wait on the worker** (approved by Sharon). `l8bus/go/overlay/vnet/VnetService.go`, `vnetServiceRequest`: run a map-reduce
request with `go`, as before `7d0c050`. The worker is free right away and delivers the replies of the other nodes. Everything else, including health,
stays in the existing queue, in order.

**Rules.** No change to `l8types/go/ifs` (FrameworkInterfaceBoundaries), no generics (NoGoGenerics), no workaround in the log service or in probler
(ReportInfraBugs).

**Test.** T4, before any fix. If it does not hang on today's code, the reason above is wrong and the work stops. The existing `TestMapReduce` does
not catch this bug: its instances run on vnics, and the bug needs the service to run in a vnet.

**Exit criteria** (Sharon). Bug 1 is done only when all of these are true:
- [x] T4 fails on the code before the fix, because of this bug.
- [x] T4 passes with the fix, and covers both parts of it.

### Bug 2: One failed answer crashes the log server

**Bug.** `LogService.Merge` casts every answer to `*l8logf.L8File` without checking it. When a node times out, its answer is an error with no
data, and the cast panics. *Seen on node1.* Bug 1 caused that timeout, but any other answer without data crashes the server the same way.

Errors that do carry data are ignored today. That is why opening a file works although the other nodes answer "no such file", and why a file that
no node has opens as an empty file. *From the code.*

**Fix.** In `l8logfusion/go/agent/logserver`:
1. `LoadData`: a file that is not on this node is a normal answer (an `L8File` with no `Data`), not an error. Any other read problem stays an error.
   Needed because of step 2: otherwise no file could be opened, since only one node has it.
2. `Merge`: check each answer first. If a node answered with an error, or with no `L8File` at all, return an error with the node and the reason, and
   log it.
3. `Merge`: if a file was asked for and no node has it, return "file not found". A file that exists but is empty still opens, as empty.

**Decision A** (Sharon): A1. When one node fails to answer, the whole query fails with an error.

**Rules.**
- FailFastNoSilentFallback: a failed node is reported, not left out. This includes a node with no connection, whose answer is empty without an error.
- ReportInfraBugs: the MapReduce cause was fixed in the framework (bug 1). This is a bug of the log service itself, so it is fixed there.
- FrameworkInterfaceBoundaries, NoGoGenerics: no change to `l8types/go/ifs` or to `L8File`, no generics.
- TestLocationAndApproach: T1 is in `l8logfusion/go/tests` and sends its queries through `IVNic.Request`.
- FollowInstructionsVerifyUserIssue: T1 reproduces the crash that was seen, a node that times out, before the fix.
- MobileRules: no UI change. Desktop and mobile share `l8logs.js`; T5 checks both.

**Test.** Section 4, T1.

**Exit criteria** (Sharon). Bug 2 is done only when all of these are true:
- [x] T1 fails on the code before the fix: the log server panics when a node times out.
- [x] T1 passes with the fix, and covers all three steps of it.

### Bug 3: A restarted node is never connected again

**Bug.** Of two vnets, the one with the higher IP connects to the lower one. It keeps a list of IPs it has `discovered` and connects to each only
once, even if that attempt failed. When the lower IP restarts, nobody connects to it again. *Seen: node1 (.93) stayed alone.*

The code has a second check, `isConnected(ip)`, but it never matches: it compares `192.168.86.93` with `192.168.86.93:27000`. It would also count
closed connections, because they are never removed from the table. *From the code.*

This is shared code, so the **main vnet (26000) has the same bug**, and so has every other project.

**Fix.** In `l8bus/go/overlay/vnet`:
1. `Connections.isConnected`: compare the IP without the port, using the existing `ipsegment.IP()`, and count only running connections.
2. `VNet.ShutdownVNic`: remove the closed connection from the table, only if the table still holds that same connection and not its replacement.
   Requests to a node that is gone then return at once instead of timing out.
3. Remove the `discovered` lists. `isConnected` decides alone, so a lost or failed connection is tried again on the next broadcast: about 10
   seconds after the restart, one minute at most.
4. `Discovery` and `DNSDiscovery` have the same connect code twice. Move it to one function with a lock, so both cannot connect to the same peer at
   the same time.

**Please check.** Step 3 without step 1 would be harmful: every node would connect again every minute. They must go in together.

**Test.** Section 4, T2.

### Bug 4: Log servers do not all know each other

**Bug.** When two vnets connect, `TriggerElections` announces their services to each other again. Its comment says "all stateful services", but it
only includes handlers that implement `IServiceHandlerCache`. `LogService` is stateful but has no cache, so it is left out. It only announces
itself at startup and 2 seconds later. A server that connects after that is never known. *Seen: node1 knew one of the two others, node3 knew none.
The reason is from the code.*

**Fix.** In `l8services/go/services/manager/ServiceActivate.go`: `Activate` already receives `sla.Stateful()` and uses it to start the first
election. Remember it for each service (removed again in `DeActivate`), and use it in `TriggerElections` instead of the handler type.

**Pattern.** The SLA decides, the same as in `Activate`. No change to `l8types/go/ifs` (FrameworkInterfaceBoundaries).

**Please check.** `TriggerElections` waits one second per service, and only vnets call it. Before the change I will list the services it would add
in the main vnet and show you. The narrow alternative is to add only `IMapReduceService` handlers to today's condition.

**Test.** Section 4, T6.

### Bug 5: The agent misses files created after it started

**Bug.** At startup the agent finds files by reading the log directory. After that, every 30 seconds, it looks for new files in `/proc`: files that
a running process has open. In Kubernetes a pod only sees its own processes, so it never finds the files of other pods. *Seen: no current logs of
chat-agent, chat-router and chat-users on any node, web-t on node2 and node3, admission and alarms on node1.*

Also, a file found by this later check is read from its end, so its first lines would be lost.

**Fix.** In `l8logfusion/go/agent/logs`:
1. `rescanLoop` calls the existing `collect()`, the same directory scan as at startup. It already skips known files, and reads new ones from the start.
2. Delete `ProcScanner.go` and `FileTracker.NewActiveFiles`, which nothing uses then.
3. Update the README, which describes the `/proc` detection.

**Pattern.** One way to find files instead of two (Maintainability: Duplication Prevention).

**Not chosen.** `hostPID: true` in the manifests would also work, but it lets the agent see every process on the node, and every project would have to
change its manifests.

**Test.** Section 4, T3.

### Bug 6: A log server restart wipes the stored logs

**Bug.** After a restart, the server opens each file with `os.Create` when its first new line arrives. That empties the file. The agent does not know,
and continues from where it was, so everything before is gone. *Seen on node1: `parser.log` has 13 KB stored of 41 KB written.*

**Fix.** Two parts, which must go in together:
1. **Server**, `LogCenter.go` `fetchFile`: open the file for append (`O_APPEND|O_CREATE|O_WRONLY`), like `SetLogToFile` in l8utils.
2. **Agent**: remember how far each file was sent, and continue from there after an agent restart. Today the agent sends every file again from the
   start, and only the wipe hides it. With part 1 alone, **every agent restart would store all the logs twice**.

The agent keeps the positions in one small file next to the log directory (`/data/logs/probler.offsets`), written after each send. If a log file is
smaller than its saved position, it was emptied and is read from the start. `TailFile` already accepts a start position.

**Pattern.** `l8book/ai/layer-8-arch.md` already describes the agent as having "crash-resume via byte offset". The code does not do it yet.

**Decision B.** Where the position is kept:
- **B1 (recommended): a file on the agent's `/data`,** as above. No protocol change, and stored history is kept.
- **B2: in each message, and the server writes at that position.** Nothing is ever stored twice, but it changes `L8LogF`, and when a service's
  log file is emptied, its stored history is overwritten.

**Consequence.** Stored logs will grow without limit, because the accidental wipe also limited them. `collector.err` on node1 already reached 104 MB. There
is no retention today, and this plan does not add it.

**Test.** Section 4, T3.

## 3. Duplication audit

| Duplicate | Action |
|---|---|
| `Discovery` and `DNSDiscovery` have the same "connect to peer" code | One function (bug 3) |
| The agent finds files in two ways, and starts tailing in two places | One `collect()` (bug 5) |
| 3-node cluster, per-node UI checks, pod crash helpers | Reuse `NODES=3 k8s/kind-start.sh`, `e2e/fixtures/nodes.ts` and `kube.ts` |

There is no new UI code, no new service, no new image and no manifest change.

## 4. Tests

Go tests live in `go/tests/` of each repo and use the system API (TestLocationAndApproach).

| # | Test | Bugs | Where | Passes when |
|---|---|---|---|---|
| T1 | 3 connected vnets, each with the log service: (a) ask for the tree, (b) open a file that one node has, (c) open an empty file, (d) ask for a file that no node has, (e) one node does not answer in time | 2 | `l8logfusion/go/tests` | (a) has all 3 nodes, (b) and (c) open, (d) returns "file not found", (e) returns an error with the node and the reason. Nothing panics |
| T6 | The same 3 vnets, connected **after** the log services started. Ask for the tree | 4 | `l8logfusion/go/tests` | The tree has all 3 nodes |
| T2 | On a 3-node KIND cluster, crash the log server with the **lowest** IP, then the same for `probler-vnet` | 3 | `probler/e2e` | The restarted vnet is connected to the other two again, and after 3 minutes there is still exactly one connection per pair of vnets |
| T3 | Create a file after the agent started. Restart the server, then the agent, writing lines in between | 5, 6 | `l8logfusion/go/tests` | The stored file is identical to the source: nothing missing, nothing twice |
| T4 | No logs involved: the existing `TestService` runs in 3 connected vnets. Send a map-reduce request, then two at the same time through different vnets | 1 | `l8services/go/tests` | No request times out, and every instance answers exactly once, the local one included |
| T5 | System > Logs in the UI of each node, **desktop and mobile**: the tree shows 3 nodes, and a click opens a file with content | all | `probler/e2e` | On all 3 nodes |

- `TestLogsService_test.go` in l8logfusion must be repaired first: it calls `ActivateLogService` without the directory, so it does not compile.
- The log tree test in `23-sys-deep.spec.ts` checks `list`, but the answer has `files`, so it passes on an empty answer. T5 replaces it.
- T1 runs all vnets on one disk, so every node would find the same file. The nodes that must miss it, or not answer, run a small test handler
  around the real `LogService`. T5 checks it with separate disks.
- T1 needs the bug 1 fix, so `l8logfusion/go/vendor` must first get the current l8bus and l8services. Its l8bus is from 2025-12-29.
- T2 needs KIND, because discovery compares IPs and one machine has only one.
- In KIND every pod has its own volume, so an agent sees only its own files there. T3 covers bug 5, and the live cluster confirms it.
- No fixed waits in e2e: `npm run lint:sleep` must pass.

## 5. Phases

Each phase starts only after you approved its bugs in section 2. **Bug 1 is fixed and tested alone. Bug 2 starts only after you accepted bug 1.**

| Phase | Repo | Work |
|---|---|---|
| 1 | l8services, l8bus | Bug 1: write T4, it must fail. Fix parts 1 and 2. T4 and the existing tests of both repos pass. You accept the result |
| 2 | l8logfusion | Bug 2 alone: write T1, it must fail. Fix. T1 passes. You accept the result |
| 3 | l8bus, probler/e2e | Bug 3: write T2 and T5, they must fail. Fix |
| 4 | l8services, l8logfusion | Bug 4: write T6, it must fail. Fix |
| 5 | l8logfusion | Bugs 5 and 6: write T3, it must fail. Fix |
| 6 | You | Review and push l8bus, l8services, l8logfusion, and refresh the vendor directories. Images take the code from GitHub |
| 7 | You | Build and push the images. Every image contains l8bus, so all of them are rebuilt |
| 8 | probler | Final verification |

- I do not commit, push, or run vendor commands. A phase that needs a change of an earlier repo in `vendor/` waits until you pushed and re-vendored
  it.
- The l8* repos must compile at Go 1.16 language level: checked with `-gcflags=-lang=go1.16` before each push. No Go generics.
- **Pushed `latest` images also reach the live cluster** on its next pod restart, because of `imagePullPolicy: Always`.

### Phase 8: Final verification
- [ ] T1-T6 pass.
- [ ] `npm run test:leader` and `npm test` give the same results as before the change, because bugs 1, 3 and 4 touch all services.
- [ ] Live cluster, desktop and mobile, on each node: System > Logs shows .93, .95 and .96, and a click opens a file.
- [ ] Live cluster: chat-agent, chat-router, chat-users, web-t, admission and alarms have current logs.
- [ ] Live cluster, only when you say so: restart one log server. It reconnects within a minute, and its stored logs are still there.

## 6. Traceability

| # | Section | Gap / action item | Platform | Phase |
|---|---|---|---|---|
| 1 | MapReduce | Bug 1, part 1: a request is sent to self | Backend | 1 |
| 2 | MapReduce, vnet | Bug 1, part 2: the wait for the other nodes blocks their replies | Backend | 1 |
| 3 | Log service | Bug 2: a failed answer crashes the server | Backend | 2 |
| 4 | vnet | Bug 3: no reconnect after a restart | Backend | 3 |
| 5 | Service manager | Bug 4: servers do not know each other | Backend | 4 |
| 6 | Log agent | Bug 5: new files are missed | Backend | 5 |
| 7 | Log service and agent | Bug 6: stored logs are wiped | Backend | 5 |
| 8 | Tests | The existing log tests do not compile (2) or cannot fail (3) | Test setup | 2, 3 |
| 9 | Images | They must contain the new code | Backend | 6, 7 |
| 10 | System > Logs | Only one node is shown | Desktop | 3 (test), 8 (verified) |
| 11 | System > Logs | Only one node is shown | Mobile | 3 (test), 8 (verified) |

## 7. Known problems not in this plan

- The Logs API can read any file in the log server's pod, not only logs.
- No retention for stored logs. Sizes above 2 GB do not fit the `size` field.
- In the bare-metal, KIND and sharon manifests every pod has its own volume, so the agent cannot see the other pods' logs.
- A page that cuts a multi-byte character fails to load. A line read while it is half written loses its first half. Lines sent while the log server
  is down are lost.
