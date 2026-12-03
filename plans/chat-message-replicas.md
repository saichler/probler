# Chat messages per chat-orm replica

**Status: phases 0-5 are done and pushed (l8common `46bc262`, l8ai `0d1efba` + `4e4b3a1`, probler `a91fd64` + `deeac62`).
Change A (section 8) is approved and implemented; its l8orm fix (section 8, "Fix A1") is pushed (l8types `90fc5d0`,
l8orm `6a2ed44`).**

**Decisions:**
- **`ChatMsgDb` is a regular transactional service again, and the service area is the replica number.** Its name stays
  `ChatMsgDb`. chat-orm-N registers it with area N, and chat pod N sends its messages to area N. The service router
  (`l8services/plans/service-router.md`, already pushed) is not used by this plan.
- **`ChatMsgDb` is not in a service group.** The other 3 chat-orm services stay in `ChatOrmGroup`.
- **No leader methods for `ChatMsgDb`.** Saves use `Multicast` and loads use `Request` with no destination UUID. The
  provider that receives a request starts the transaction and forwards it to the leader itself
  (`ServiceManager.Handle`, `T01_Create.go`). The area 81 services keep sending like today, because `Multicast` there
  would reach all 3 chat-orm pods and each would start its own transaction.
- **For now, a conversation that moves to another chat pod loses its history** (limit 13). How and when to copy its
  messages is parked (section 5).
- **Change A (2026-12-02, section 8): area 81 has no transactions and no group.** `ChatCnvDb`, `ChatGrpDb` and
  `ChatStatDb` stop using transactions and `ChatOrmGroup`. Saves are multicast to every chat-orm replica, and reads go to
  any one replica with `Request("")`. Rebalancing multicasts the released conversations and does not wait for a reply.
  This replaces the area 81 parts of the decisions above, of section 1 and of design 9.

## 1. Goal

Each message is saved on only one chat-orm replica: the one with the same replica number as the chat pod that owns the
conversation. Everything that is not a message works like today and is saved on every chat-orm replica.

| Service in each chat-orm pod | Area | Group | Transactions | Saved on |
|---|---|---|---|---|
| `ChatCnvDb` (conversations and members) | 81, like today | `ChatOrmGroup`, like today | on, like today | every replica |
| `ChatGrpDb` (groups) | 81 | `ChatOrmGroup` | on | every replica |
| `ChatStatDb` (custom statuses) | 81 | `ChatOrmGroup` | on | every replica |
| `ChatMsgDb` (messages) | **the pod's replica number (0, 1, 2, ...)** | **none** | on, like today | **only that replica** |

All 4 services already exist and already run in the same chat-orm process. No service is added or renamed.

### Compatibility
| Repo | Change | Breaks other projects? |
|---|---|---|
| l8orm | **None** | No |
| l8common | One new function. Existing exported functions keep their signatures and behavior | No |
| l8ai | Breaking changes, which are allowed: `ActivateOrm` takes the login, database name and replica number | Yes |
| l8services, l8types, l8bus, l8test | None. The service router stays in l8services, but nothing in this plan uses it | No |
| l8utils, l8pollaris, l8secure | None | No |

## 2. Design

1. **Replica number.** chat and chat-orm call l8bus's `health.SetReplicaFromHostname` before they connect. It takes the
   number at the end of the hostname (`probler-chat-orm-1` -> `1`) and puts it in `SysConfig().Replica`, which the node
   also sends in its health. In all 5 manifests both are StatefulSets without `hostNetwork`, so the hostname should be
   the pod name. Each program stops at startup with a clear error if its hostname does not end in a number from 0 to
   255. That range is also the range of a service area (`byte`).
2. **Why `ChatMsgDb` has no service group.** In l8services, `resolveGroup` (`ServiceManager.go:224`) replaces the name
   and area of a grouped service with `(group, 0)` for elections, leaders and participants. If `ChatMsgDb` stayed in
   `ChatOrmGroup`, all its areas would share one leader and all 3 chat-orm pods as participants, so a batch for area 1
   would be committed on all 3 pods. Without a group, each `(ChatMsgDb, N)` has its own election and one participant,
   chat-orm-N, which is also its leader. A regular transaction then saves the batch only there.
   - `NewOrmSLA` puts every ORM service in `L8SG`, so `ChatMsgDb` must clear it with `SetServiceGroup("")`. With an
     empty group, `ServiceGroup()` returns the service's own name, and `ServiceActivate.go:99` does not map it to a
     group. This uses the existing SLA setter; nothing in the framework changes.
   - The current comment in `ChatMsgDbService.go` says the group is there so leader requests do not reach another
     project's ORM node in `L8SG`. Without a group this also holds: only chat-orm pods provide `ChatMsgDb`.
3. **Aliases.** `chat-00`, `chat-01`, ... and `chat-orm-00`, `chat-orm-01`, ... probler's `CreateResources` adds the
   vnet port (`chat-orm-00-26000`). **Nothing is sent by alias.** Alarms already puts its hostname in its alias
   (`"alm-" + HOSTNAME`).
4. **Database.** One per pod, named `<ChatStoreConfig.Name>_<replica>`, with two digits: `problerchat_00`,
   `problerchat_01`, ... The 4 services of a pod use that one database. The login is still found by
   `ChatStoreConfig.Name` (`problerchat`), so l8secure does not change when replicas are added.
   - **Not `postgres-chat-00`:** `start-postgres.sh` does not quote the name, so `CREATE DATABASE` fails on hyphens.
   - **Not `postgres_chat_00`:** the project name must be in it. The local manifest mounts the server's `/data`, so
     another project on the same server could use the same `/data/postgres/postgres_chat_00` folder.
5. **Saving messages.** The aggregator sends them to `ChatMsgDb` with `ifs.Multicast` instead of `ifs.Leader`
   (`writebehind.go`; the l8utils aggregator already supports `Multicast`), and with area = the chat pod's replica
   number instead of 81. Area N has one provider, chat-orm-N, so the batch reaches only it. A batch comes from one chat
   pod, so it goes to one replica and is never split.
6. **Loading messages.** The chat pod uses `vnic.Request("", ChatMsgDbService, <its area>, GET, query, timeout)`
   (`messageload.go`, `messageread.go`). With no destination, the vnet picks one provider of that area
   (`DESTINATION_Single`, `VNet.go:255`), which is chat-orm-N. The chat pod gets that replica's reply.
7. **A restarted chat pod** has the same number. If it is back before its conversations move, it reclaims them by
   `ownerPod`, like today, and loads their messages from the same area. Their history is kept, except for saves that
   failed (limit 6) or were not finished yet (like today).
8. **A conversation that moves** (rebalancing, or a lost chat pod) **loses its history** (limit 13). The new owner saves
   and loads its messages in its own area. The old messages are not copied or deleted.
9. **Conversations, groups and statuses** keep using `Leader`, `LeaderRequest` and `LeaderGet` in area 81. A chat pod
   still finds the conversations it owns with `ownerPod`, including those that moved to it.
10. **A chat-orm pod that restarts** gets a new UUID, registers area N again and is elected the leader of
    `(ChatMsgDb, N)`, because it is the only participant. While it is down, area N has no provider (limit 6).

**Chat pods do not need any of these:** a chat-orm UUID lookup, a destination UUID, leader methods for `ChatMsgDb`,
their own `ChatMsgDb` handler, a list of waiting messages, or changes to `release()` and shutdown.

## 3. Duplication audit

| Code | Type | Where it goes |
|---|---|---|
| Reading the replica number from the hostname | behavior | Already in l8bus (`health.ReplicaOf`, `health.SetReplicaFromHostname`); not written again |
| Two-digit replica number for the aliases and the database name, and the replica as a service area | behavior | l8ai `go/ai/common/replica.go` (new), which reads `SysConfig().Replica` |
| Database name, login, starting Postgres (`startDb`, in `go/prob/chat-orm/main.go` today) | behavior | l8ai `go/ai/orm/start.go` (new) |
| Turning a reply into elements or an error (in `LeaderGet` today) | behavior | l8ai `go/ai/common/leaderget.go`: moved into a new `ElementsOf(resp, serviceName)`. `LeaderGet` and the two `ChatMsgDb` loads use it, so it is not copied. `LeaderGet` and its other callers do not change |
| `CreateResources` and its arguments | configuration | stays in each program |

## 4. Phases

The phases are in push order. Image builds use the latest pushed modules. **Nobody may build probler images between
the l8ai push and the push of probler's own changes (phase 4).** The l8common push does not change existing services.
Before each change, I show the exact diff and wait for approval. Each commit and push needs its own instruction.

### Phase 0: shared code (l8ai), pushed with phase 2
- `go/ai/common/replica.go`: the replica number as a service area, the two-digit number, and the `chat-NN` and
  `chat-orm-NN` aliases.
- `go/ai/orm/start.go`: finds the login, starts Postgres and activates the 4 services. It replaces `startDb` in
  probler's chat-orm.

### Phase 1: one new function (l8common, existing callers unchanged)
`go/common/service_factory.go`:
- `ActivateServiceNoCacheDb(sla, creds, login, dbname, vnic)` takes the login and database names separately. Only
  chat-orm uses it.
- The private `activateService` takes both names. `ActivateService` and `ActivateServiceNoCache` pass their `dbname`
  for both, so their callers do not change.

### Phase 2: chat-orm and chat (l8ai, breaking changes allowed)
| File | Change |
|---|---|
| `orm/ChatMsgDbService.go` | Area = the replica number instead of `aicommon.ServiceArea`. `SetServiceGroup("")` instead of `ChatOrmGroup`, with its comment updated (design 2). Pass the login and database names |
| `orm/activate.go` | `ActivateOrm` takes the login, database name and replica number |
| `orm/ChatCnvDbService.go`, `ChatGrpDbService.go`, `ChatStatDbService.go` | Pass the login and database names. Area 81, `ChatOrmGroup` and transactions stay |
| `common/leaderget.go` | The reply handling moves into `ElementsOf(resp, serviceName)`, which `LeaderGet` calls. `LeaderGet` behaves the same |
| `chat/writebehind.go` | `ChatMsgDb` saves use `ifs.Multicast` and the chat pod's replica area |
| `chat/messageload.go`, `chat/messageread.go` | `ChatMsgDb` loads use `vnic.Request("", ...)` with the chat pod's replica area, then `ElementsOf`. `messageload.go` also gets a comment change: a new owner no longer always loads the history |
| `chat/instance.go` | Keeps the replica area for the files above, and the same comment change |
| `go/tests/ChatEnv.go` | Give the chat and chat-orm test nodes the same replica number, and pass the new `ActivateOrm` arguments. **I have not checked how to set the replica number on these test nodes, or which tests expect history after a move.** Those tests change too. If the number cannot be set there, I stop and report it |

`chat/ormread.go` and `users/users.go` keep `LeaderGet` (area 81), and the area 81 saves keep `Leader`. `proto/l8ai.proto` does not change. Every file stays
under 450 lines.

### Phase 3: probler
- `go/prob/chat/main.go` and `go/prob/chat-orm/main.go`: use the new aliases, and call `SetReplicaFromHostname` before
  `nic.Start()`. They stop if it returns an error. chat-orm also uses the shared startup code.
- `k8s/`: chat-orm goes from 1 to 3 replicas, the same as chat, in all 5 manifests: `local`, `baremetal`, `gke`,
  `kind` and `sharon-k8s`. **Storage does not change:** `local` keeps `hostPath`, and `gke` keeps its shared disk, as
  l8book requires.

### Phase 4: tests (probler `e2e/`)
- **No test connects to the database, for reads or writes.** `sql()` in `fixtures/kube.ts` is not extended or used by
  new tests.
- **Messages are checked per replica through the web API.** l8common registers web endpoints for each service with its
  name and area (`web.New(sla.ServiceName(), sla.ServiceArea(), 0)`), so each chat-orm pod should register its own
  `ChatMsgDb` area. A GET to `/N/ChatMsgDb` then reaches the leader of area N, which is chat-orm-N, and returns only its
  messages. **I have not checked the web path format for these areas or whether the test user may read `ChatMsgDb`.**
  If either does not work, I stop and report it.
- **Conversations, members, groups and statuses are checked with a GET to area 81.** It returns the `ChatOrmGroup`
  leader's copy. The 3 copies should be the same; the tests do not compare them, because it is already known that they
  can differ after missed saves (limit 2).
- Update the chat pod tests (`tests/stack/01-chat-stack.spec.ts`) for 3 chat-orm replicas. Their current database
  checks (`sql()`) are replaced: message checks with `/N/ChatMsgDb`, and the others with a GET to area 81.
- **Two of them check that history survives a move, which is no longer true.** T3 updates them: "the conversations of a
  lost chat pod move..." and "a memory-heavy chat pod hands idle conversations over...".
- Tests (T6, T10 and T13 are not used):

| # | Test | Must pass |
|---|---|---|
| T1 | A new conversation gets 60 messages, more than the 50 a chat pod keeps in memory. Once they are saved, its chat pod (number N) is restarted and reclaims it | All 60 messages can be read through the chat API, and the next one is number 61. **`/N/ChatMsgDb` has all 60, and the other two areas have none of them.** If the conversation moved instead, the test fails. **The test must allow time for the saves**, because the API cannot show when they finish |
| T2 | Conversations, members, groups and custom statuses are created and changed | A GET to area 81 returns them as they were saved |
| T3 | Lost chat pod, and rebalancing (updates the two current tests) | **Moved:** the conversation, title and members stay, and numbering continues from the old `lastSeq`. The old messages are not returned. **The old messages are only in the old owner's area, and the new ones only in the new owner's area.** New messages can be read, also after the new owner restarts and reclaims the conversation. An open browser still gets new messages. **Not moved:** all messages can be read. The old-message check changes when copying is added |
| T4 | One chat-orm pod that is **not the `ChatOrmGroup` leader** is deleted, and the test asks for messages older than the 50 in memory, of a conversation owned by the chat pod with the same number, before the replacement is ready. How the test finds the `ChatOrmGroup` leader is not designed yet. If it cannot without the database, I stop and report it | The load returns an error, **not an empty page**. Once the pod is back, the older messages can be read, and new messages are still there after their chat pod restarts and reclaims the conversation. **Messages sent while the pod is down are not checked (open question 2)** |
| T5 | chat-users restarts | Groups and custom statuses load again |
| T7 | Messages sent while their chat-orm is down, followed by rebalancing or a clean stop of the chat pod | **On hold until open question 2 is decided** |
| T8 | After T4, check the services and their saves | The `ChatOrmGroup` participants and leader are only chat-orm pods. **Each `ChatMsgDb` area is provided only by the chat-orm pod with that number**, checked in the health records. New conversations, groups and statuses are returned by a GET to area 81 |
| T9 | Clients cannot set `message_replica` | **Parked with `message_replica`** |
| T11 | A conversation without `message_replica` | **Parked with `message_replica`** |
| T12 | One test pod each for chat and chat-orm starts with a name that does not end in a number. They use the deployed images, their own labels and an empty temporary disk, and are deleted afterwards | Each pod exits with an error that names the problem. It does so before it joins the vnet, and chat-orm before it starts Postgres |

**T13 (Targets still use transactions) is dropped,** because it checked that the l8orm change did not affect Targets,
and this plan no longer changes l8orm. The full suite in phase 5 still covers the other l8orm services.

**T6 (all 3 copies match after restarts) is dropped,** because it would only confirm limit 2, which is already known.

### Phase 5: final verification on KIND
Only official images and scripts, Playwright/API tests, and one step at a time with a report after each:
1. Build all the images with the official scripts and deploy them together. They include the service router's new
   health field, and I have not checked how nodes with the old l8types handle it.
2. Refresh KIND with the official scripts and set `probler-topo` to 0.
3. Check the pods, hostnames, aliases and module versions. Check the replica numbers and the `ChatMsgDb` areas in the
   health records (`/0/Health`). How to check the database names without connecting to the database still has to be
   worked out.
4. Run the Tanto/chat tests on desktop and mobile, for the chat popup and the Tanto page: open it, load, send,
   receive, create a group, and change a status.
5. Run the chat pod tests, with T1-T5, T8 and T12. T7 is on hold, and T9 and T11 are parked.
6. Run the Targets PUT test and the full suite, to check that the other l8orm services still work. The API key tests
   belong to another session, so I only report their failures.
7. **Scale tests run only when asked.** They need the probler KIND running and refreshed. Compare 5K and then 7.5K with
   the runs of 2026-11-29. Also check for moved conversations, because each move loses history.

## 5. Known limits

Limits 7 and 14 of the earlier version came from the service router and no longer apply, so their numbers are not used.

### Accepted for this plan
1. **`hostPath` in the local manifests.** Nothing ties a chat-orm pod to a server. If it restarts on another server,
   its files stay behind:
   - The first time, it starts with an empty database.
   - If it goes back later, it has its old data, but not what it saved or missed in between.
   - Its messages are then missing, and its conversations, groups and statuses can be missing or out of date. If it
     becomes the `ChatOrmGroup` leader, chat loads that data.

   Today's single chat-orm can also lose access to its data this way. With 3 replicas, the copies can also stop
   matching.

13. **A conversation that moves loses its history** (decided for now; copying is parked).
    - **When:** rebalancing moves idle conversations. Also, if a chat pod is missing for 15 seconds (`LostGrace`), its
      conversations move. **If a normal restart or update takes longer, they can lose their history too.** A restarting
      pod only counts as back after it has loaded its conversations. I have not measured how long that takes with many
      of them.
    - **What the user sees:** the conversation, title, members and numbering stay, but its old messages are gone, with
      no error. An open browser can keep showing the ones it already has until the thread is loaded again. The list can
      still show the last old message as the preview, or show old messages as unread.
    - **Tanto** keeps the conversation's saved summary, but not the old messages that came after it.
    - **The old messages are not deleted.** They stay in the old area. If the conversation later moves back to a pod
      with that number, they can be loaded again, but the messages saved in other areas are then missing.
    - **Resent messages:** chat checks for duplicates only in the messages it has in memory. A message accepted just
      before a move and sent again after it can be saved twice, in different areas and with different numbers.

### Need your decision: approving the plan accepts them
2. **Replicas do not catch up, even after a normal update.** A chat-orm pod misses conversation, group and status
   saves while it is down or restarting. At first startup, the pods start one at a time, so later ones can miss early
   saves. l8orm has no catch-up, and the general `Sync()` is off. Later saves repair only the conversations they
   cover, and a PATCH does nothing on a replica without that row. If an out-of-date replica becomes the `ChatOrmGroup`
   leader:
   - **A removed member could get back in**, because the old member list is loaded.
   - Two chat pods could own one conversation, because the old `ownerPod` is loaded.
   - A message number could be used twice, because the old `lastSeq` is loaded.
   - Conversations, groups or statuses could be missing.

   **Today's single chat-orm does not have this problem, because there are no other copies to differ from. I
   recommend not deploying this design outside KIND until replicas can catch up.** That needs catch-up in the
   framework, as a separate plan. The tests do not check this limit. Messages are not affected, because each area has only one copy.
3. **This does not fix the 7.5K backlog.** Conversation saves are what fell behind; messages kept up. Conversation saves
   still go through the `ChatOrmGroup` leader one batch at a time, and each batch now waits for every replica. **The
   backlog may get worse.** Message saves are now split over 3 leaders, one per area.
4. **A failed conversation save can be lost.** If one replica fails, the transaction fails, and l8services tries to
   undo it on the others. Chat pods do not wait for a reply, so they do not retry.

### Other limits
5. **Scaling.**
   - chat-orm needs a replica for every chat pod number, so both have the same number of replicas.
   - A new replica can take new messages, but it starts without the conversations, groups and statuses (limit 2). **A
     running system cannot be scaled up safely until replicas can catch up.**
   - Rebalancing can move conversations to a new chat pod, and removing a chat pod moves its conversations. **Both lose
     their history** (limit 13).
   - Messages in the area of a removed chat-orm replica cannot be read while it is gone.
6. **There is one copy of each message.** While chat-orm-N is down, area N has no provider. Chat pod N cannot load
   messages from the database; it still has the latest ones it holds in memory. **Its new saves are lost** (open
   question 2): a `Multicast` to an area with no provider reaches no one. I have not checked whether the vnet
   reports it; the chat pod does not wait for a reply, so it would not see it either way. A load with no provider is failed by the vnet ("Cannot find destination port") and, from earlier
   reading, waits for its full timeout. Right after chat-orm-N restarts, a request can still reach its old UUID until
   that registration is removed; T4 covers this for loads.
8. **No rollback for messages.** A batch has one participant, so if saving it fails there is nothing to undo on other
   replicas, and it is not sent again (open question 2).
9. **Direct web API.** Each `ChatMsgDb` area has its own web endpoints. Tests use GET on them (phase 4). Writes through
   them are not blocked, as decided.
10. **GKE.** All chat-orm pods share one `ReadWriteOnce` disk, as l8book requires. Their database folders are
    separate, but pods on different servers cannot all use the disk, so some may not start.
11. **Existing data.** The new databases start empty. The old `problerchat` files are not changed or deleted,
    but chat does not read them. This plan does not move data. **If any environment has chat data to keep,
    it needs a migration plan before deployment.**
12. **PUT gap.** Each replica does its own DELETE and POST in separate database transactions, so a conversation can
    briefly be missing on any replica. This plan does not change that.

### Decided: how tests check the data
1. **Tests use the web API, never the database.** Messages are read per replica with a GET to `/N/ChatMsgDb`, and
   conversations, members, groups and statuses with a GET to area 81, which returns the leader's copy. The 3 copies
   of area 81 data are not compared, because limit 2 already says they can differ.

### Open question for later
2. **What happens when a replica fails to save a message?** This will be handled later. Until then, the message can be
   lost (limit 6). T7 waits for this.

### Parked
3. **How and when to copy messages when a conversation moves.** Nothing is designed or built for this in this plan.
   Until it is decided, limit 13 applies.
   - **`message_replica` is parked with it**, and so is the agreed check that skips a conversation without it. The
     chat pod uses its own area, so nothing would read the field now. The plan does not add the field or the check,
     so T9 and T11 wait too.
   - With this plan, one conversation can have messages in several areas after it moves. A later copy has to handle
     that.

## 6. Traceability

| # | Section | Gap / Action Item | Platform | Phase |
|---|---|---|---|---|
| 1 | chat, chat-orm | Replica number from the hostname, and aliases | Backend | 0, 3, 5; T12 |
| 2 | chat-orm | Shared startup code (duplication) | Backend | 0, 3 |
| 3 | l8orm | No change | Backend | 5 (full suite) |
| 4 | l8common | Separate login and database names; existing functions behave the same | Backend | 1, 5 |
| 5 | chat-orm | A database per replica, with the project name | Backend | 0, 1, 2 |
| 6 | chat-orm | `ChatMsgDb` area = replica number, with no service group; the other services are unchanged | Backend | 2; T1, T3, T8 |
| 7 | chat | Saves (`Multicast`) and loads (`Request` with no destination) use the chat pod's own area | Desktop + mobile | 2; T1, T3 |
| 8 | chat | `message_replica` and its missing-field check | Backend | Parked (item 3); T9, T11 |
| 9 | chat-orm | A chat-orm restart (new UUID) or one that cannot be reached | Backend | Design 10; T4 covers loads. Failed saves are open question 2, with T7 |
| 10 | probler | Same replica count in all 5 manifests; storage unchanged | Deployment | 3, 5 |
| 11 | chat-users | Groups and statuses still work | Desktop + mobile | 4, 5; T2, T5 |
| 12 | e2e | T1-T5, T8 and T12, with no database connections (T7 is on hold) | Desktop + mobile | 4 |
| 13 | e2e | Per-replica message checks through `/N/ChatMsgDb` | Desktop + mobile | 4; T1, T3 |
| 14 | l8ai | Go test setup for replica numbers and the new arguments | Backend | 2 |
| 15 | chat-orm | Replicas that miss saves (limit 2) | Backend | Known limit, not tested; needs a framework catch-up plan |
| 16 | chat-orm | Backlog (limit 3) | Backend | 5, when scale tests are asked for |
| 17 | Every service that uses l8orm | No regressions | Desktop + mobile | 5 |
| 18 | chat | Chat pods do not run `ChatMsgDb` and are not in `ChatOrmGroup` | Backend | No change; T8 |
| 19 | chat | A moved conversation loses its history, but still works for new messages (limit 13) | Desktop + mobile | Comments in 2; T3 |
| 20 | chat | Copying messages when a conversation moves | Desktop + mobile | Parked (item 3) |
| 21 | chat, chat-orm | A pod name without a number stops startup | Backend | 3; T12 |
| 22 | chat-orm, chat, chat-users | Change A: area 81 without transactions or group; multicast saves, `Request("")` reads | Backend | 8 |
| 23 | chat-orm | Change A: conversation backlog at 7.5K | Backend | 8, when asked |

Limits 1, 4-6 and 8-12 are not fixed by this plan, so they have no phase.

## 7. Rule check

| Rule | How this plan follows it |
|---|---|
| PlanRequirements | Duplication audit, platforms, traceability and final verification are included. Nothing starts before approval |
| Backward compatibility | No l8orm change. l8common only gains a function. Only l8ai has breaking changes |
| FrameworkInterfaceBoundaries | `l8types/go/ifs` does not change. Existing SLA setters and service areas are used |
| Duplication prevention | The replica number comes from l8bus. Phase 0 puts the other shared code in l8ai once. `LeaderGet` and the `ChatMsgDb` loads share `ElementsOf` |
| K8sRules | `local` keeps `hostPath` and `gke` keeps its shared disk. Env vars stay the same across each project's modes, and `imagePullPolicy` and the wait containers stay |
| ServiceName limit (10 characters) | No new or renamed services |
| ProtobufRules | No proto changes |
| PUT and PATCH | No change. PUT stays a full element, and PATCH updates existing rows |
| IDs | Conversation and message IDs stay UUIDs |
| SecurityRules | No l8secure change. The login lookup stays the same |
| VendorAndGit | No `vendor/` edits or `go mod` commands. Git commands only when told |
| Maintainability | Files stay under 450 lines. No Go features newer than 1.16 |
| Testing | KIND with official images and Playwright/API tests only. Tests never connect to the database; they use GETs on the web API. Go tests are updated so they build, but are not run locally |
| No workarounds | A framework problem is reported and not worked around. Each replica is reached through its own service area with a regular transaction |

## 8. Change A: no transactions in area 81

**Why:** at 7.5K (2026-12-02) about 33K of the 90K conversations were still not saved when the run ended, and saving
them took about 14 minutes more (about 7 on 2026-11-29, with one chat-orm). Conversation saves go through the
`ChatOrmGroup` leader one batch at a time, and each batch waits for all 3 replicas. chat-orm used about 0.3 cores
per pod meanwhile. **Decided:** give up the confirmed save on all 3 replicas for speed. Each sender multicasts, and
each replica saves on its own (`ServiceManager.Handle` calls the handler directly when there is no transaction).
**This needed Fix A1 below:** l8orm's `OrmService` ignored `SetTransactional(false)`.

| Service in each chat-orm pod | Area | Group | Transactions | Saved on |
|---|---|---|---|---|
| `ChatCnvDb`, `ChatGrpDb`, `ChatStatDb` | 81 | **none** (`SetServiceGroup("")`, as `ChatMsgDb`) | **off** (`SetTransactional(false)`) | every replica that receives the multicast |
| `ChatMsgDb` | the replica number | none | on, no change | only that replica |

### Changes (l8ai; plus Fix A1 in l8types and l8orm)
| File | Change |
|---|---|
| `orm/ChatCnvDbService.go`, `ChatGrpDbService.go`, `ChatStatDbService.go` | `SetTransactional(false)` and `SetServiceGroup("")`, comments updated |
| `orm/activate.go`, `common/defaults.go` | Package comment updated; `ChatOrmGroup` removed (nothing else uses it) |
| `chat/writebehind.go` | Conversation saves: the aggregator uses `ifs.Multicast` instead of `ifs.Leader` |
| `chat/release.go` | The released conversations are sent with `Multicast`. If the send itself returns an error, the conversations stay, like today; otherwise they leave without a reply |
| `users/groups.go`, `users/status.go` | `vnic.Leader` -> `vnic.Multicast` |
| `common/leaderget.go` -> `common/ormget.go` | `LeaderGet` is replaced by `OrmGet(vnic, serviceName, query, timeout)`: `Request("", serviceName, 81, GET, ...)` + `ElementsOf`. `LeaderGet` had no other callers |
| `chat/ormread.go`, `users/users.go` | Reads use `OrmGet` instead of `LeaderGet` |
| `go/tests/` | Only what stops building, or expects the group, changes |

probler: only comments in `e2e/fixtures/chatstore.ts` and the specs ("the leader's copy" -> "one replica's copy"). The
tests already poll until a save shows up, so they work with any replica. **A test can pass on one replica while another
missed the save;** the tests do not compare replicas (limit 2).

### Fix A1: l8orm ignored `SetTransactional(false)` (approved 2026-12-03)
**Found at 7.5K (2026-12-03):** Change A made the backlog about 6 times longer (about 12 conversations/s, 88 minutes,
against about 42/s and 14 minutes). `OrmService.TransactionConfig()` always returned the service, so the 3 area 81
services stayed transactional. With `Multicast`, each of the 3 replicas started its own transaction for the same
batch, so each batch was saved 3 times through the leader. The chat-orm profile showed `OrmService.Put` under
`TransactionManager.commit`, and only these 3 services receive PUTs.

**Fix (backward compatible):** the SLA's transactional flag defaults to false, and some `OrmService` SLAs never set it
but rely on transactions (l8pollaris `TargetService`, l8orm `persist.Activate`). So transactions are turned off only on
an explicit `SetTransactional(false)`:
| Repo | Change |
|---|---|
| l8types `90fc5d0` | `ServiceLevelAgreement.TransactionalSet()`: true once `SetTransactional` was called (field + getter only) |
| l8orm `6a2ed44` | `OrmService.TransactionConfig()` returns nil when `TransactionalSet() && !Transactional()`; otherwise unchanged |

Every `OrmService` SLA in the `saichler` repos was checked: only the 3 Change A services call `SetTransactional(false)`.
l8services dereferences `TransactionConfig()` without a nil check only inside transactions. **Still open:** without a
transaction, `l8bus` `RX.notifyRawDataListener` handles each multicast batch inline, one at a time per pod.

### What changes in the known limits
- **Limit 3 (backlog):** expected to be fixed, because batches no longer wait for each other or for all replicas.
  **Not measured until a scale run is asked for.** The limit can move to each replica's own database writes.
- **Limit 2 (replicas do not catch up) gets worse.** Before, chat only read the leader's copy, so a stale replica was
  read only after it became the leader. **Now any read can go to any replica**, so a replica that missed a save is read
  right away, at random:
  - A reclaim after a restart may miss conversations, or see an old `ownerPod`.
  - After rebalancing, a replica that missed the released conversations still has the old `ownerPod`; if the old pod
    restarts and reads that replica, it reclaims them again (two owners).
  - chat-users may load a group or status that is missing or old.
  - A conversation loaded from a stale replica can have an old member list or `lastSeq`.
- **Limit 4 changes:** there is no rollback any more. A replica that fails a save stays without it; the others keep it.
- **New: a save to a replica that is down or restarting is lost for that replica**, with no error to the sender.
- **New: after rebalancing, the new owner can load the header before the released one reaches the replica it reads.**
  It then sets its own `ownerPod` and saves the header again, so this is only a problem if that replica also missed
  earlier saves (limit 2).
- **New: two saves of the same conversation can arrive in a different order on different replicas** only if the vnet
  reorders multicasts; I have not checked whether it can. The aggregator sends one batch at a time per chat pod.

### Verification on KIND (official images and scripts, one step at a time)
1. Build and deploy all images, refresh KIND, `probler-topo` at 0.
2. Health: `ChatCnvDb`, `ChatGrpDb`, `ChatStatDb` in area 81 only on chat-orm pods, as today.
3. Tanto/chat tests, the chat pod tests (`01-chat-stack`, `03-chat-replicas`) and the full suite.
4. **7.5K only when you ask**, comparing the conversation backlog with today's run.
