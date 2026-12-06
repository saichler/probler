# tanto-scale

Load tool for the Tanto scale test ([plans/tanto-scale-test.md](../../../plans/tanto-scale-test.md)). It creates scale
users, logs them in, gives each one a Tanto conversation on the `llmsim` profile, and runs staged chat load through
probler's REST API. Tanto answers through the l8opensim LLM simulator, so the test measures Tanto and the chat stack,
not a real model.

It uses only the Go standard library and is its own module, so it builds without the probler vendor tree:

```bash
GOWORK=off go build -o tanto-scale .
GOWORK=off go test ./...        # runs every command against a fake probler server
```

## Commands

| Command | Does |
|---|---|
| `seed-users` | Creates `scale-00001` … `scale-<n>` with the operator role through the admin account (`POST /73/users`). Users that already exist count as done |
| `count-users` | Counts the scale users on the server |
| `login` | Logs every scale user in (`POST /auth`) and stores the tokens in the state file |
| `prepare` | The users' Tanto conversations: `-chats` per user, 5 by default (`POST` + `PATCH /81/ChatConv`, `llmProfileId=llmsim`) |
| `run` | Staged load (below) |
| `cleanup` | Deletes the scale users |

Creating users needs an account that may write `L8User`: on probler that's `admin`, which needs the TEST security
image (`../l8secure/build-images.sh probler amd64 test`, admin without TFA). Pass it with
`-admin-user admin -admin-pass 'abAdmin123!'`. The default scale password (`-user-pass`) follows the probler policy:
at least 10 characters and no 3 repeated or sequential characters.

Tokens expire after one hour. A call refused with `invalid Token`, `Session expired` or 401 logs the user in again and
is retried once; the summary prints the number of refreshes.

After any chat pod restart, run `./reprepare.sh` (after `login`): conversations created before a chat restart can no
longer be read, so every user gets a new one.

`prepare` and `run` refuse to start when the profile's provider is not `llmsim*`, so a scale run never reaches a real
LLM (`-allow-real-llm` overrides it).

## How a turn is measured

A virtual user sends `POST /81/ChatMsg`, then polls `GET /81/ChatMsg`
(`select * from ChatMessage where conversationId=<id> sort-by seq descending limit 10 page 0`) until an agent message
(kind 3) appears after its own message. Polls start 100ms after the send and the gap doubles up to `-poll` (±25%
jitter). Turn latency is from the POST to that poll, so it's accurate to about the current poll gap.

- A system message (kind 2) instead of an answer counts as an **error reply** and a failed turn.
- No answer within `-reply-timeout` (120s) counts as a **timeout**.
- More than one agent message after one user message counts as a **multi reply**. This is informational, not a failure.

Polling adds read load the UI (which uses WebSocket pushes) doesn't create. Keep that in mind when reading
`msg-poll` numbers.

## Stages

`run -stages 100,500,1000,2500,5000,10000 -ramp 5m -hold 15m -think 5s..30s` ramps the active users up to each stage
size, holds, and judges the hold:
PASS when turn p99 ≤ `-p99-max` (5s) and failed turns ≤ `-max-fail-rate` (0.1%). It stops at the first failing
stage unless `-stop-on-fail=false`.

Each virtual user runs scripts back to back: multi-turn conversations from the llmsim catalog (`-catalog
.../scenarios/catalog/conversation.json`, `{{param}}` values picked per session) and single-shot `#sim:<flavor>` turns
(`-single-shot-pct`, 30% by default). Every script gets a new Tanto conversation (`-new-conv-per-script`).

By default (`-chats 5`, `CHATS=5` in `run-scale-test.sh`) every user has 5 open Tanto chats instead. Each chat runs
one catalog script in a cycle: after its last turn it starts again from the first, in the same conversation, so the
conversations keep growing for the whole run. The user sends each turn to the next chat in turn, with the think time
between turns. `-chats 0` brings back one script at a time (single shots, `-new-conv-per-script`).

Output: a tally of distinct errors per endpoint (IDs removed), plus a progress line every `-report` (also written to `-csv`), a summary line per stage, and a per-endpoint table with
call counts, p50/p99/max and status codes.

## Running the phases

`run-scale-test.sh` runs the plan's phases against kind and keeps everything under `results/<timestamp>/`, including
`kubectl top` and llmsim `/sim/stats` samples every 30s:

```bash
./run-scale-test.sh smoke                        # one user, one minute
./run-scale-test.sh seed                         # 10K users, tokens, conversations
./run-scale-test.sh stages                       # S1..S6
./run-scale-test.sh burst                        # 10K users, 0-2s think time
SOAK_USERS=2500 ./run-scale-test.sh soak         # 2h at the highest passing stage
FAULT_USERS=1250 ./run-scale-test.sh faults      # llmsim limited, chaos, default
```

Overload mode: `PARALLEL=1 THINK=0s..0s` runs all chats of every user at once, each turn right after the previous reply.

Environment: `LLMSIM` (llmsim from this host, default `https://localhost:9080`), `LLMSIM_CA` (llmsim's CA, default
`l8opensim/go/llmsim/certs/llmsim-ca.crt`), `LLMSIM_FROM_POD` (llmsim from a pod,
default `https://172.18.0.1:9080`; seed points the llmsim LLM providers at it), `N`, `STAGES`, `RAMP`, `HOLD`, `KCTX` (default `kind-probler`).

Before a run, `ulimit -n` must be high on the host running the tool (10K users need 10K+ sockets).

## Loops and profiling (`loop/`)

| Script | What it does |
|---|---|
| `loop/scale-loop.sh` | Fresh KIND per stage, `START` + `STEP` until the first failure, then bisects to `RES`. Summary in `results/scale-loop-<date>.txt` |
| `loop/res-monitor.sh` | Every 30 s: memory and CPU of each chat pod (cgroup files; KIND has no metrics-server); every 2 min: messages per conversation in chat-orm |
| `loop/drain-sampler.sh` | Conversations and messages saved by chat-orm, to see when the saves end |
| `loop/pprof-grab.sh <alias> <dir> <tag>` | 5 s CPU and heap profile of a process through the Health API: `GET /probler/0/Health?body={"aUuid":…,"pprofCollect":true}` |
| `loop/run-10k-pprof.sh` | 10K users with profiles of chat-agent, chat and chat-router at the hold start and whenever chat-agent CPU passes `PEAK` cores |
