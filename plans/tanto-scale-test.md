# Tanto Scale Test — 10K Users on kind with the LLM Simulator

## Goal

Measure how Tanto (the probler AI agent, `probler-chat-agent`) and the chat stack behave when 10,000 users talk to it.
The LLM simulator (l8opensim `llmsim`) replaces the real model, so the test measures Tanto, not the GPU behind it.

Questions this test answers:

1. How many concurrent Tanto conversations can the kind deployment hold before latency or errors degrade?
2. Which component saturates first: chat-agent, chat, chat-router, chat-users, chat-orm, the web server, or the vnet?
3. Does anything leak (memory, goroutines, file descriptors) over a long run?
4. How does Tanto handle LLM-side trouble: 429s with `Retry-After`, 5xx, dropped connections, malformed tool calls?

## Components under test

| Component | kind manifest | Replicas today | Role in the test |
|---|---|---|---|
| `probler-webui2` | `k8s/probler-kind.yaml` | 1 | REST entry point (`https://localhost:2443`): `/auth`, `/73/users`, `/81/*` |
| `probler-chat` | same | 3 | Chat messages and conversations (`/81/ChatMsg`, `/81/ChatConv`) |
| `probler-chat-router` | same | 2 | ChatPeer rows and routing |
| `probler-chat-users` | same | 2 | Presence and groups |
| `probler-chat-orm` | same | 1 | Chat persistence |
| `probler-chat-agent` | same | 1 | Tanto: calls the LLM provider of the conversation's profile |
| `probler-vnet` | same | 1 | Overlay bus every service talks through |
| llmsim | host process, `:9080` | 1+ | Provider `llmsim` (`http://192.168.1.176:9080/v1`, key `sk-sim-tanto-1`) |

The `llmsim` provider and the `llmsim` and `llmsim-muse` profiles are already in
`l8secure/go/secure/plugin/probler/probler.json`.

## Request flow per simulated user

These are the same calls the UI (`l8chat-core-actions.js`) and the e2e helpers (`e2e/pages/Chat.ts`) make:

1. `POST /auth` `{user, pass}` → bearer token.
2. `POST /81/ChatConv` `{conversationId: <uuid>, peerKind: 3, peerKey: "agent|<userId>", title}` creates a Tanto conversation.
3. `PATCH /81/ChatConv` `{conversationId, llmProfileId: "llmsim"}` points it at the simulator.
4. `POST /81/ChatMsg` `{messageId: <uuid>, conversationId, body, llmProfileId: "llmsim"}` sends a turn.
5. The reply arrives as a ChatMessage from Tanto. The load tool sees it through a WebSocket push (as the UI does) or by polling
   `GET /81/ChatMsg` `select * from ChatMessage where conversationId=<id> sort-by seq descending limit 5 page 0`.
6. The user waits a think time, then sends the next turn (step 4).

Latency for a turn = time from the `POST /81/ChatMsg` until Tanto's reply is visible.

## Phase 0 — Environment and smoke test

1. **Host limits.** kind runs on one Docker node. Record host CPU and RAM, and raise `fs.inotify` and `nofile` limits.
   10K users means 10K+ sockets at the web server and the load tool.
2. **llmsim on the host.**
   ```bash
   cd ../l8opensim/go/llmsim && go build -o llmsim ./cmd/llmsim
   ulimit -n 1048576
   ./llmsim serve -listen :9080 -profile default
   curl http://192.168.1.176:9080/health
   ```
3. **kind up.** `k8s/kind-start.sh` (use `SKIP_SIM=1` if the device simulator isn't needed; it adds background load).
   Keep the device sim off for the first runs so the numbers show chat load only. Add it back in Phase 6.
4. **Reachability.** From inside the chat-agent pod:
   `kubectl --context kind-probler -n probler exec probler-chat-agent-0 -- wget -qO- http://192.168.1.176:9080/health`.
5. **Smoke test.** Log in as `operator`, open Tanto, pick the "Simulator" profile, send one message, get a reply.
   Check `GET /sim/stats` on llmsim: the request count went up by one or more (tool-call steps add requests).
6. **Per-session uniqueness.** llmsim returns the same reply for the same request unless the OpenAI `user` field is set per
   session. Check in llmsim stats or logs whether Tanto sends `user`. If it doesn't, every user that sends the same first
   message gets the same reply text. That's acceptable for load, but write it down. The load tool lowers this by using
   different prompts and `#sim:<flavor>` tags.

Exit criteria: one Tanto turn works end to end through llmsim on kind.

## Phase 1 — Load tool (`go/scale/tanto`)

Write a Go tool. Go handles 10K concurrent sessions in one process with goroutines; Playwright can't.

Subcommands:

| Command | Does |
|---|---|
| `seed-users -n 10000 -prefix scale -concurrency 50` | Creates users `scale-00001` … `scale-10000` (operator role, one shared password) via admin `POST /73/users`. Idempotent: skips users that exist |
| `login -n 10000` | Logs every user in, stores tokens in a local file, reports `/auth` throughput and errors |
| `prepare -n 10000` | Creates one Tanto conversation per user and sets its profile to `llmsim` |
| `run -users N -ramp 5m -duration 30m -think 5s..30s -turns 6..9` | Runs the load (Phase 3) |
| `cleanup -prefix scale` | Deletes the users and their conversations |

Design points:

- One goroutine per virtual user, one shared `http.Transport` with a high `MaxIdleConnsPerHost`, and TLS verification off for
  the kind self-signed certificate.
- Conversation scripts come from `l8opensim/go/llmsim/scenarios/catalog/conversation.json` (6–9 turn real-life sessions),
  plus single-shot prompts tagged `#sim:data_query`, `#sim:report_file`, `#sim:csv_generate`, `#sim:qa_chat` and
  `#sim:code_review`, for a mix of short and long replies and tool calls.
- Reply detection: WebSocket push first (closest to real users). Fall back to polling every 1s with jitter.
  Polling adds read load of its own, so the report says which mode was used.
- Metrics, every 10s and at the end: turns sent, replies received, p50/p90/p99/max turn latency, HTTP status counts per
  endpoint, timeouts (no reply in 120s), and active sessions. Output as CSV for charts.
- Rate cap per stage, so a stage measures a known load instead of "as fast as possible".

## Phase 2 — Seed 10K users

1. Run `seed-users -n 10000`. Record the elapsed time and the user-create rate.
2. Verify: `GET /73/users` `select count(*) from L8User where userId=scale-*` returns 10,000.
3. Run `login -n 10000`. Record `/auth` p99 and errors. Auth is a plausible early bottleneck (password hashing).
4. Run `prepare -n 10000`. Record the conversation-create rate.
5. UI check: log in as `operator` and open the chat sidebar and user search. The user list, `searchUsers` and the system
   Users table must stay usable with 10K rows.

Exit criteria: 10K users, 10K tokens and 10K Tanto conversations, with no errors left after retries.

## Phase 3 — Load stages

Each stage: ramp over 5 minutes, hold for 15 minutes, collect everything, then go to the next stage. Stop at the first stage
that fails the success criteria. That stage, and the one before it, are the result.

| Stage | Concurrent active users | Think time | Approx. turns/sec |
|---|---|---|---|
| S1 | 100 | 5–30s | ~6 |
| S2 | 500 | 5–30s | ~30 |
| S3 | 1,000 | 5–30s | ~60 |
| S4 | 2,500 | 5–30s | ~150 |
| S5 | 5,000 | 5–30s | ~300 |
| S6 | 10,000 | 5–30s | ~600 |
| Burst | 10,000 | 0–2s for 2 minutes | as fast as the system takes it |

Each session runs a 6–9 turn conversation, then starts a new conversation (as the same user), so history length stays realistic.

## Phase 4 — Soak

The highest passing stage, held for 2 hours. Watch for pod memory growth (`kubectl top`) and goroutine and heap growth
(pprof from chat-agent and chat, saved under `pprof/`). Also watch chat-orm storage growth and restarts.

## Phase 5 — LLM fault behavior

At ~50% of the highest passing load, switch the llmsim profile while the test runs:

1. `limited`: RPM/TPM caps cause 429s with `Retry-After`. Expected: Tanto retries or backs off, and users get either a delayed
   reply or a clear error message, never silence. No retry storms in `/sim/stats`.
2. `chaos`: 429/500/503, dropped connections, truncated answers, malformed tool calls. Expected: no chat-agent crash or restart,
   no stuck conversations, and an error reply to the user when the LLM fails for good.
3. Back to `default`: throughput recovers to baseline within a minute.

## Phase 6 — Scale out and repeat

1. Raise `probler-chat-agent` replicas (1 → 3) and repeat the stage that failed. This checks that Tanto spreads conversations across
   instances, and that no conversation gets two replies or none.
2. Scale whatever saturated next (chat, chat-router, webui2) and repeat.
3. Turn the device simulator back on and rerun the highest passing stage, to see chat under realistic background load.

## Observability

| Source | What |
|---|---|
| Load tool CSV | Turn latency percentiles, errors per endpoint, active sessions |
| llmsim `GET /sim/stats`, `GET /metrics` | LLM requests/sec, tokens, 429/5xx injected; compare to turns sent to find amplification (tool calls per turn) |
| `kubectl top pods` every 30s | CPU and memory per pod |
| `kubectl get pods` | Restarts, OOMKilled |
| Pod logs | chat-agent errors, timeouts, LLM errors |
| pprof | CPU and heap profiles of chat-agent and chat at each stage's hold |
| Host | CPU, memory, load avg; the kind node shares everything with the load tool and llmsim |

## Success criteria (per stage)

- Turn latency p99 below 5s. The LLM answers instantly, so this is all Tanto and chat overhead.
- Below 0.1% failed turns (no reply in 120s or a non-2xx on send).
- No pod restarts or OOMKills.
- Every sent message gets exactly one reply (checked after the stage from ChatMessage counts per conversation).
- Memory flat during the hold, within ±10% after warm-up.

## Risks and open points

- **One-node kind is the ceiling.** The load tool, llmsim and every pod share one host. Run the load tool with
  `GOMAXPROCS` capped and/or on another machine, and report host saturation together with the results. Results show
  bottlenecks and relative capacity, not production numbers.
- **chat-agent runs one replica.** It's the likely first bottleneck. Phase 6 checks that it scales horizontally.
- **WebSocket fan-out.** 10K live sockets on one `probler-webui2` pod may be the real limit before Tanto. Measure it apart
  from Tanto by holding 10K idle connected sessions with no messages.
- **Deterministic replies.** See Phase 0 step 6.
- **Seeded data stays.** 10K users persist in the security store. `cleanup` must run, and re-seeding must be idempotent.
- **Real LLM safety.** Before every run, check that all scale conversations use `llmsim` (the default profile is TestLLM).
  The tool's `prepare` step sets the profile and `run` refuses to start if any conversation uses another profile.

## Deliverables

1. `go/scale/tanto` load tool with a README.
2. A results report per run: stages passed, latency and error charts, resource charts, the first bottleneck found, and
   recommendations (replica counts, limits, code hot spots from pprof).
