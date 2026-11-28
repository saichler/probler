# Tanto Scale Test — Results (2026-11-26/27)

Plan: [tanto-scale-test.md](tanto-scale-test.md). Tool and raw results: `go/scale/tanto/` (`results/<phase>/`).

## Summary

- **Capacity:** Tanto on the kind deployment holds **500 concurrent users** (about 30 turns/s) with p99 under 140ms
  and no failures. It **collapses at about 55–60 turns/s**: 1,000 users on the committed config (3 chat replicas), and
  about 1,300 users with 6 chat replicas.
- **The bottleneck is the chat message service (`probler-chat`), not Tanto and not the LLM.** At the collapse, the
  loaded chat pods ran at 125–180% CPU each, while `probler-chat-agent` (Tanto) used 5–19%. llmsim answered 393K
  requests in an average of 273µs.
- **A collapse doesn't recover on its own.** It ends with Tanto (and once chat-router) crashing on an `l8utils` bug,
  conversations that can't be read any more, and 100% failed turns until the chat stack is restarted and users open
  new conversations.
- **Adding chat replicas doesn't help yet.** New conversations land on only some of the pods: with 6 replicas, 3 pods
  carried all the load and 3 sat idle.
- **Soak (500 users, 2 hours):** 0 failures between session expiries, but **chat pod memory grows about 230MB per hour
  per pod** and isn't released, and p99 drifts upward. When users' sessions expire, the conversations they're using
  are lost (about 5 minutes of near-outage when every session expires at once).
- **10,000 users** were created, logged in and given conversations without errors. Running 10K users at once was not
  reachable: the system fails at about 1,000–1,300.
- **Three crash bugs** came up under load in shared Layer 8 libraries (`l8utils`, `l8ql`, `l8alarms`). Details are in
  [Bugs found](#bugs-found).

## Setup

| Item | Value |
|---|---|
| Cluster | kind, one node (`probler`), on a 16-core / 30GB host. The device simulator was off, so the chat load is the only load |
| Images | All 18 probler images rebuilt on the TEST security image (`l8secure/build-images.sh probler amd64 test`, admin without TFA) and pushed as `:latest` |
| LLM | l8opensim `llmsim` on the host (`sudo`, 1M open files), profile `default` unless stated. kind pods reach it at `http://172.18.0.1:9080/v1` (the `llmsim` provider was updated at runtime; `probler.json` still says `192.168.1.176`) |
| Load | `go/scale/tanto` (Go). Each virtual user runs llmsim catalog conversations (6–9 turns) and single `#sim:<flavor>` turns (30%), with a new Tanto conversation per script and 5–30s think time |
| Turn latency | From `POST /81/ChatMsg` until Tanto's reply (kind 3) shows up in a `GET /81/ChatMsg` poll. Polls start at 100ms and back off to 1s |
| Pass criteria | p99 ≤ 5s and ≤ 0.1% failed turns during the hold |

## Setup phase (10K users)

| Step | Result |
|---|---|
| Create users (`POST /73/users`, 50 parallel) | 10,000 in 1m59s, **84 users/s**, p50 582ms, p99 1.23s. Slow, see finding 8 |
| Count check (100 IDs per query) | 10,000 of 10,000, p50 344ms per query |
| Log in (`/auth`) | 10,000 in 1.0s (9,600/s), p99 16ms |
| Create Tanto conversations | 10,000 in 2.2s (4,600/s), p99 17ms |

## Load stages (committed config: 3 chat replicas, 1 Tanto)

| Stage | Result | Turns in hold | Turn p50 / p99 | Notes |
|---|---|---|---|---|
| 100 users | PASS | 5,108 | 104ms / 129ms | about 6 turns/s |
| 500 users | PASS | 25,598 | 110ms / 137ms | about 30 turns/s |
| 1,000 users | **FAIL** | 22,324 (57% failed) | 137ms / 11.2s | Fine for about 3 minutes at 56–58 turns/s, then p99 rose from 0.2s to 2.5s, then collapsed (turns took 5–55s, then crashes) |

Timeline of the collapse at 1,000 users:

1. Chat pods were at 95–140% CPU each and memory kept rising (255MB → 347MB per pod). `chat-orm` was at 1.2GB.
2. Turn latency climbed, and Tanto's turns hit the internal timeout (`ChatAgent: turn …: Timeout Reached!`).
3. A late response to a timed-out request crashed `probler-chat-agent` (`panic: send on closed channel`, bug 1).
4. Throughput fell to 0. Conversations then came back `not owned by this instance` (bug 4): 107K of 225K polls failed.

## Burst (500 users, 0–2s think time)

Peak **124 turns/s** for about 30 seconds, then queueing: turns took 15–27s and throughput settled at 20–37 turns/s for
the rest of the run. Nothing failed and nothing crashed, but the slowest turn (29.4s) was close to Tanto's internal
timeout, and `probler-box` and `probler-alarms` crashed again (bugs 2 and 3).

## LLM faults (250 users)

| llmsim setting | Result | p50 / p99 | Notes |
|---|---|---|---|
| `limited` as shipped | PASS | 108ms / 137ms | **No 429s were produced.** The profile only caps concurrent requests at 500 per pool, and with instant replies 250 users never reach that. A cap of 3 didn't trigger either |
| `chaos` (about 8% of LLM calls fail in some way) | FAIL (0.45%) | 113ms / 1.8s | Tanto's retries absorb most faults. 38 turns got an **error reply**, none went unanswered. Good behavior; it misses only the strict 0.1% bar |
| `default` right after | PASS | 112ms / 348ms | Recovered right away |
| forced 30% `http_429` | FAIL (3.5%) | 1.6s / 7.1s | 3,587 429s. Tanto backs off and retries. 67 turns got an error reply and **34 got no reply at all within 120s** (finding 7) |

## Scale-out (6 chat replicas)

| Stage | Result | Turns in hold | p50 / p99 |
|---|---|---|---|
| 1,000 users | PASS | 33,973 | 113ms / 154ms |
| 2,500 users | **FAIL** (100%) | 27,202, none answered | — |

Only `probler-chat-3/4/5` (the pods added by the scale-up) took load, at 42–73% CPU for 1,000 users. `chat-0/1/2` stayed
at about 0.1% CPU (finding 5). The 2,500 stage collapsed at about 1,250–1,500 active users and 61 turns/s, the same way
as before: the 3 loaded pods at 124–162% CPU, Tanto timing out, then a crash. It didn't recover during the 10-minute
hold.

## Soak (500 users, 2 hours, committed config)

**Result: 197,616 turns, 1.3% failed (FAIL against the 0.1% bar). All the failures came in two bursts when every
user's session expired at once.** Between the bursts there were 0 failures at 26–30 turns/s.

| Time | Turns/s | p50 / p99 | Notes |
|---|---|---|---|
| 0–56 min | 27–30 | 130–149ms / 340–700ms | 0 failures. p99 rose slowly from about 385ms to about 700ms |
| about 57 min (first session expiry) | dropped to 0–4 | 1–3s | 285 error replies (`chat: message … rejected: Session expired`), then failed polls with `not owned by this instance` and 374 turns that never got a reply |
| 61 min | 29 | 137ms / 512ms | Recovered about 5 minutes later, once users had moved on to new conversations |
| 61–118 min | 26–29 | 138–144ms / 410–560ms | 0 failures |
| about 118 min (second session expiry) | same pattern | | 289 more error replies, 378 more turns with no reply |

- **Session expiry (finding 9):** tokens last one hour, and all scale users logged in at the same moment, so they all
  expired together. The tool logs the user in again (1,000 refreshes in total). On the server side, though:
  - messages already in flight are accepted (200) and then rejected asynchronously, which shows up as an error
    reply;
  - the conversations being used at that moment become unreadable (`not owned by this instance`, 12,560 failed
    polls), the same way a pod restart orphans them (bug 4).

  Real users' sessions expire at different times, so the effect would be spread out, but every user who is mid-session
  when their token expires loses that conversation.
- **Memory (finding 10):** chat pod memory grew steadily for as long as the pods ran, about 230MB per hour per pod and
  never released: 120MB → 800MB per pod over 3 hours (this soak plus the earlier 1-hour attempt, with no restarts in
  between). `chat-orm` sat at 3–6GB. `chat-agent` stayed flat at about 90–127MB. Baseline p99 went from about 137ms
  (early stages) to about 450–550ms as memory grew.
- `probler-box` and `probler-alarms` kept crashing during the soak (bugs 2 and 3), 7 restarts each in total.

A first soak attempt is kept as `results/soak/soak-attempt1.log`: 96,565 turns with 0 failures until the 1-hour session
expiry. The tool then didn't recognize `Session expired` as an expired token; that's fixed in the tool.

## Bugs found

| # | Where | What | Effect |
|---|---|---|---|
| 1 | `l8utils/go/utils/requests/Requests.go` (`Wait` → `cleanup`, `SetResponse`) | When `Wait()` times out, `cleanup()` closes `responseChan`. A response that arrives late then sends on the closed channel. The `select { … default: }` doesn't help, because a send on a closed channel panics even inside a `select` | Crashed `probler-chat-agent` (2 times) and `probler-chat-router` (once) at the moment of overload. Fix: don't close the channel, or guard the send with a closed flag under `mtx` |
| 2 | `l8ql/go/gsql/interpreter/comparators/Equal.go:99` (`eqStringMatcher`) | `left.(string)` with a nil `left` (an attribute with no value) | `panic: interface conversion: interface {} is nil, not string` crashed `probler-box` 7 times during the test, even at 100 users. Tanto's tool queries trigger it |
| 3 | `l8alarms/go/alm/notification/engine.go:43` (`Engine.Notify`) | Unchecked type assertion on the notification policy | `panic: … is nil, not *alm.NotificationPolicy` crashed `probler-alarms` 7 times, likely on Tanto turns that acknowledge or annotate alarms |
| 4 | chat (l8ai chat services) | After chat pods restart, existing conversations can't be read: `chat: conversation <id> is not owned by this instance`, and a header query by ID fails with `a conversation query must select … a conversationId you belong to`. Sending to them still returns 200 | Every conversation from before a restart is lost to its users. Confirmed on a conversation the load never touched (`scale-09999`) |
| 5 | chat conversation placement | New conversations go to only some of the chat pods (the newest ones after a scale-up) | Adding replicas doesn't add capacity |
| 6 | Tanto + chat | No recovery after overload: Tanto restarts, but turns keep failing until the chat stack is restarted (which then triggers bug 4) | An overload becomes an outage |
| 7 | Tanto retry path | Under heavy throttling (30% 429), about 1.2% of turns never got any reply, neither an answer nor an error | Users see silence |
| 8 | security users service | Creating users runs at about 84/s (p50 582ms at 50 parallel requests) | Onboarding 10K users takes 2 minutes. Fine for setup, slow for bulk import |
| 9 | chat + sessions | When a user's session expires (1 hour), messages already in flight are accepted (200) and then rejected asynchronously (`chat: message … rejected: Session expired`), and the conversations in use become unreadable (`not owned by this instance`) | Each expiry costs the user their current conversation. With all users expiring together it was about 5 minutes of near-outage and 1.3% failed turns over the soak |
| 10 | `probler-chat` (and `chat-orm`) | Memory grows about 230MB per hour per chat pod under steady load and is never released (120MB → 800MB in 3 hours). `chat-orm` at 3–6GB. p99 drifts from about 137ms to about 500ms along with it | A leak, or a cache with no bound: over days, pods would run out of memory |

Unchecked `interface{}` type assertions (bugs 2 and 3) and request handling that doesn't recover from panics mean one
bad request takes down a whole service. Recovering per request in the service manager would turn these into failed
requests instead of restarts.

## Recommendations

1. Fix bug 1 (`l8utils`) first. It turns overload into crashes, and the crashes cause the unrecoverable state (bugs 4
   and 6).
2. Make chat conversation ownership survive restarts (bug 4), and spread new conversations across all chat replicas
   (bug 5). Then rerun Phase 6 to check that capacity scales with replicas.
3. Find the chat memory growth (bug 10) with a heap profile after an hour of soak, and check `chat-orm` memory
   bounds.
4. Tie conversation ownership to the conversation, not to the session or the pod, so token expiry and restarts don't
   orphan conversations (bugs 4 and 9). Reject messages from an expired session at the POST, not asynchronously.
5. Profile `probler-chat` CPU. Each loaded pod handles only about 20 turns/s using more than a core. Part of that load
   is the load tool's polling (below); the rest is message writes, history reads and push fan-out.
6. Guard the nil type assertions in `l8ql` and `l8alarms`, and recover from panics per request in the service manager.
7. Make Tanto always answer a turn: an error reply when its retries run out (finding 7) instead of silence.
8. Rebuild and push the normal (non-test) images. The registry's `probler/*:latest` images are currently the TEST
   build, where admin has no TFA.

## Limits of this test

- **Polling:** the tool polls for replies; real users get WebSocket pushes. At about 1 poll per turn when replies are
  fast, this roughly doubles chat reads. Under overload it rises to about 6 polls per turn and adds to the overload.
  The 55–60 turns/s ceiling is therefore lower than with real users, but bugs 1 and 4–6 don't depend on polling.
- **One node:** every pod, llmsim and the load tool share one host, though host load stayed at 3–8 of 16 cores, so the
  host wasn't the limit.
- **Background load:** the device simulator was off, so there was no inventory or alarm traffic.
- **Simulated LLM:** llmsim answers instantly. With a real model, turns take seconds, fewer turns run at the same time
  per user, and the collapse would come at more users. The chat-side cost per turn stays the same.
- **Repeated replies:** I didn't check whether Tanto sends a per-session `user` to the LLM, so replies to identical
  first messages may repeat. This doesn't change the load.
