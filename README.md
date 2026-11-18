# OpenCode Swarm MCP

A single-host, persistent supervisor for bounded OpenCode tasks. An interactive
OpenCode agent starts a run through MCP; the supervisor coordinates work, schedules up
to nine autonomous sessions, retains shared facts/checkpoints, and independently
verifies the result.

This is a working initial implementation, not a production-hardened distributed
agent platform. It adopts Sapper's fact/intent, handoff, model-tiering and
watchdog concepts without copying its competition runtime or pentest doctrine.
No Sapper installation, tmux, or Claude Code is required.

## What is implemented

- SQLite WAL state, full-synchronous transactions, persistent deadlines and
  idempotent run acceptance.
- A commander planning turn, dependency-aware specialist tasks, and a separate
  verifier in the default staged mode. Opt-in peer mode starts equal workers
  on one objective without a commander or assigned specialties.
  The global and per-run caps include **all** autonomous sessions.
- Peer investigation claims with expiring leases, durable broadcasts/addressed
  messages, incremental updates, and candidate rejection feedback.
- Economy/strong model tiers; failed worker attempts escalate to the strong
  model. The commander can also explicitly assign a strong-tier task.
- Task-scoped memory with provenance, evidence, verification labels and
  revision filtering. Independent conversations share knowledge, not hidden
  reasoning or continuously synchronized context.
- Signed, attempt-scoped worker capabilities; fenced checkpoint/memory writes
  after cancellation, expiry, or replacement.
- Schema-validated plan/result submission tools: an agent can correct invalid
  arguments in-session without replaying its task. Accepted submissions persist
  across restarts and are published only after the session is idle.
- Recovery by inspecting saved OpenCode sessions. Accepted-but-ambiguous
  dispatches are reconciled, never blindly replayed.
- Short, authenticated MCP control calls over local Streamable HTTP. Closing
  the initiating OpenCode client does not cancel accepted work.
- Code-mode Git worktrees, serialized patch integration, replay receipts, and a
  combined final patch. The original checkout is not modified or committed.
- Pause, resume, explicit uncertain-attempt retry, cancellation, reported-usage
  budgets, and independent process supervision templates.
- Opt-in authenticated VS Code Agent Host callbacks to a registered Copilot
  chat, with durable delivery records, idle gating, expiry and no blind replay.

## Requirements

- Node.js **24 or later**, npm, and Git for code mode.
- OpenCode **1.18.34**, the version tested against the installed binary.
  The adapter deliberately rejects a different configured server version.
- A configured OpenCode provider and sufficient provider concurrency/quota.
  Use provider/model IDs from your own OpenCode configuration; no model access
  is bundled.
- A trusted local machine. This service is **not an execution sandbox**.

SQLite may produce an experimental-feature warning on some Node releases.

## Quick start

Run these commands from this project directory:

```sh
bash scripts/setup.sh
```

The script checks prerequisites, installs locked dependencies, builds, and
initializes configuration if missing. It preserves existing configuration.
See [requirements.md](./requirements.md) for system-tool installation and a
short OpenCode CLI test walkthrough. It does not start services or model calls.

`init` creates an ignored `swarm.config.json` and private state under
`~/.local/share/opencode-swarm`. It refuses to overwrite an existing
configuration. It generates three separate credentials:

- `control-token`: administrator MCP access.
- `capability-key`: signing key for scoped worker capabilities.
- `opencode-password`: authentication for the dedicated OpenCode server.

**Edit the generated configuration before starting work:**

1. Set `allowedRoots` to the exact repositories or parent directories you
   authorize. Repositories outside these roots are rejected after resolving
   symlinks.
2. New configurations use `"models": "auto"`: all roles follow the dedicated
   runtime's resolved OpenCode `model` setting. If none is configured, auto uses
   the default model only when exactly one provider is connected. Multiple
   connected providers without a configured model cause an explicit error:
   the swarm will not guess which billing account to charge.
   Alternatively, set all four role entries to explicit provider/model IDs.
   Commander/verifier/strong can share a stronger model and workers a cheaper one.
3. Keep `dataDir` outside every target repository. Use a private, local disk,
   not a network filesystem or a shared directory.
4. Ensure the configured ports are free. The default worker server is 4096;
   the supervisor is 7331. If your interactive OpenCode already uses 4096,
   change `opencode.url` to a separate local port.

The full configuration shape is in
[examples/swarm.config.example.json](./examples/swarm.config.example.json).
Relative configuration paths resolve against the configuration file.

### Subscription and billing routing

The supervisor cannot discover which subscription you intend to use from your
interactive chat or infer remaining credits. A connected provider is not proof
that a model is included in a subscription. Selecting a model in the interactive
TUI does not automatically synchronize that choice to the independent server.

For OpenCode Go, use provider ID `opencode-go`, not `openrouter` or `opencode`.
For example, explicit role models may use `opencode-go/mimo-v2.6-pro` for
commander/verifier/strong and `opencode-go/mimo-v2.6-flash` for workers, **if**
those models are available to your account. Other subscriptions require their
own provider IDs and authentication; not every chat subscription permits API use.

`npm run doctor` prints the resolved role routes and validates connected
providers and model catalog entries without a model call. Check those routes
before a trial. Catalog validation cannot prove remaining quota or entitlement.
Routes resolve at supervisor startup; restart after changing them. There is no
automatic cross-provider fallback. Auto deliberately uses the same model for
all roles rather than guessing which models are cheap or included.

### Opt-in durable contributions

Peer runs may add `collaboration: {}`. Equal peers can atomically create and
claim narrow work with `work_claim`, then immediately save evidence using
`contribution_publish`. Findings survive restarts and cancellation, are visible
through `peer_updates`, `run_status` and `run_result`, and **never mean success**.
Generic coding findings do not merge patches: a complete isolated candidate and
independent verifier are still required. Existing runs without this option keep
their original behavior.

For finite, structured, read-only research, explicitly declare a record contract:

```json
{
  "execution": "peers",
  "mode": "research",
  "collaboration": {
    "roundTokens": 100000,
    "reservePercent": 25,
    "structured": {
      "keys": ["src/a.ts", "src/b.ts"],
      "keyField": "path",
      "collection": "files",
      "recordSchema": {
        "type": "object",
        "properties": {
          "path": { "type": "string" },
          "dependencies": { "type": "array", "items": { "type": "string" } }
        },
        "required": ["path", "dependencies"],
        "additionalProperties": false
      }
    }
  }
}
```

This is an addition to the usual `run_start` fields, not a complete request.
Contracts use locally resolvable draft-7 JSON Schema (no remote schema fetching).
At most 100 unique keys and 500 contributions are accepted per run.

- `work_claim({capability})` atomically selects one uncovered/conflicted key.
  An explicit `key` renews a claim. Generic work requires `key,title,summary`.
  Claims expire after five minutes, at the attempt deadline, or on fencing.
  One live claim per peer avoids hoarding; a contested claim is a normal result.
- Publish **after each item**, before reading the rest of the corpus:
  `contribution_publish({capability,key,summary,evidence,recordJson})`.
  `recordJson` is deliberately a JSON-encoded single record; all other call
  arguments are flat. The server validates its schema and exact key.
  Generic findings omit `recordJson`.
- Identical contributions are idempotent. Conflicting versions are retained and
  prevent assembly. Any peer may claim a conflict, inspect evidence, and resolve
  it with `resolves:[all current contribution IDs for that key]`. Deliberately
  reviewing a completed key requires `work_claim({capability,key,challenge:true})`.
- Complete, conflict-free coverage produces `{"<collection>":[records...]}` in
  declared key order. The supervisor pins the candidate, fences and drains peers,
  then dispatches an independent verifier. Success retains the exact assembled
  answer; the verifier cannot silently replace it with an acknowledgment.
  Rejection requires actionable evidence and `rejectedKeys`; only those records
  reopen, with all prior evidence retained. Recovery remains attempt-bounded.
- Defaults stop an attempt after 100,000 reported tokens **without a durable
  contribution**, then fence/confirm idle before bounded replacement. The last
  25% of the token allowance is reserved for completion/verification; incomplete
  coverage blocks explicitly rather than consuming this reserve indefinitely.
  Reported usage is lagging, so neither the exploration threshold nor total
  budget is a hard prepaid cap. Contributions are unverified until accepted.
- Assembly is opt-in and research-only, not an arbitrary code-patch merge.
  The assembled summary must fit the existing 16,000-character result limit.
  Large tasks should use a smaller caller-declared corpus/output contract.

### Start the two independent services

Terminal 1:

```sh
npm run runtime
```

This starts a dedicated `opencode serve`, writes the worker-agent configuration
under the private state directory, and loads the OpenCode password without
printing it. Provider credentials come from your existing OpenCode
authentication or explicitly supplied provider environment variables.
Before starting, the wrapper resolves OpenCode configuration locally and adds
worker-only overrides disabling every inherited MCP except `swarm_memory`.
Project configuration files are skipped in this runtime. Global provider
configuration and authentication remain available; your interactive OpenCode
configuration is not edited. Restart the managed runtime after changing global
MCP entries so the overrides are refreshed.

Terminal 2:

```sh
npm start
```

The supervisor adopts saved sessions on each reconciliation tick. It remains
available for run-status/control calls when OpenCode is unavailable; its health
endpoint reports scheduler errors and it does not dispatch new work.

Terminal 3:

```sh
npm run doctor
```

`doctor` verifies authentication, server connectivity, the pinned version,
and shared-memory MCP readiness for the current directory without model calls.
Use `npm run doctor -- /absolute/approved/repository` to check another workspace.
It rejects unrelated enabled worker MCP connections. Agent configuration is
also checked when an assignment is created.

Use `SWARM_CONFIG=/absolute/path/to/config.json` for a non-default configuration.
If the environment variable named by `opencode.passwordEnv` is set, it overrides
the password file. Set the same value in both services when overriding it.

### Connect your interactive OpenCode

Keep the **control** configuration separate from the dedicated **worker**
configuration. Merge
[examples/opencode-control.json](./examples/opencode-control.json) into the
configuration of your interactive OpenCode client.

In the terminal launching that interactive client:

```sh
export SWARM_CONTROL_TOKEN="$(cat "$HOME/.local/share/opencode-swarm/control-token")"
opencode
```

Adjust the path if you changed `dataDir`. OpenCode expands
`{env:SWARM_CONTROL_TOKEN}` in the example's Authorization header. Do not commit
the resolved token into configuration. Restart/reconnect the MCP server after
changing configuration.

The dedicated runtime uses
[examples/opencode-workers.json](./examples/opencode-workers.json), generated
with the configured supervisor port. Workers get scoped collaboration, memory
and submission MCP tools, not control tools. Their supplied capability binds writes to the
current run/task/attempt, rather than trusting a model-supplied worker ID.

### Start a task

Ask your interactive agent to call `swarm_run_start` with an input like
[examples/run-start.json](./examples/run-start.json). Supply a real approved
repository path, meaningful acceptance criteria, and a new idempotency key.

Example user instruction:

> Use swarm_run_start to research this repository with up to six agents, a
> 90-minute deadline and a 500,000-token reported-usage budget. Require
> evidence-backed findings and independent verification. Return the run ID;
> do not keep a tool call open waiting for completion.

Use `swarm_run_status`, `swarm_run_events`, and `swarm_run_result` for subsequent
inspection. The supervisor uses the configured models, not the interactive
agent's model. **Starting a run can incur provider charges.**

For code tasks, explicitly pass `"mode": "code"`. The repository must be a clean,
committed Git repository root. Research is the default and denies editing and
shell tools.

### Equal peers on one objective

Pass `"execution": "peers"` to `run_start`, alongside `"mode": "code"` or
`"mode": "research"`. Omitted execution, or `"staged"`, preserves the original
commander/DAG pipeline. See [examples/run-peers.json](./examples/run-peers.json);
replace its repository and vague bug description with the actual symptoms.

For example, ask your interactive agent:

> Use swarm_run_start with execution=peers, mode=code and maxAgents=3 to find
> and fix this bug: [symptoms and reproduction]. Give every peer the same
> objective, require a regression test and independent verification, and use
> a 30-minute deadline and a consciously authorized 500,000-token budget.
> Return the run ID.

The lifecycle is:

1. Start up to `maxAgents` equal peers on the complete objective, subject to
   global capacity. There is no commander, fixed specialty, or preplanned DAG.
2. Peers choose hypotheses dynamically, claim investigations, and share
   findings/messages. They read incremental updates while working; this is
   **polling**, not push injection into an ongoing model turn.
3. Each code peer edits its own isolated worktree. Shared knowledge does not
   automatically copy another peer's code. Peers must incorporate useful
   findings into their own complete candidate.
4. The first idle peer with an accepted successful result and nonempty
   evidence becomes the candidate. Fence the other peers immediately and wait
   for their sessions to report idle before integrating that candidate.
5. Launch an independent verifier against the candidate snapshot. It uses
   the same agent cap, not an extra uncounted slot. Only verifier success
   publishes the combined final patch and marks the run successful.
6. On an evidence-backed verifier `failure`, publish rejection feedback and
   restart eligible peers with fresh isolated workspaces based on the
   **rejected candidate's integrated files**. This is fix-forward, not rollback.
   Checkpoints and shared findings survive. `blocked`, unsafe publication,
   non-retryable provider errors, deadlines, or exhausted budgets require
   operator attention rather than silently accepting a candidate.

Claims expire after `leaseMs` (default 60 seconds), bounded by the attempt
deadline. Peers must repeat `claim` to renew; reading updates does not renew
claims. Fenced, stopped or expired owners cease to hold claims. A completed
investigation is immutable: new evidence should open a follow-up. Claims are
coordination hints, not filesystem locks.

The model-facing write contracts use **flat arguments**, without a `command`
or `message` envelope:

```json
{"capability":"YOUR_ATTEMPT_CAPABILITY","action":"propose","key":"cache-key","title":"Cache normalization","summary":"Compare equivalent inputs"}
{"capability":"YOUR_ATTEMPT_CAPABILITY","action":"claim","key":"cache-key"}
{"capability":"YOUR_ATTEMPT_CAPABILITY","action":"conclude","key":"cache-key","summary":"Supported conclusion","evidence":["cache.ts:10"]}
```

These are three separate `investigation` calls. `claim`/`release` accept only
`capability`, `action` and `key`; `propose` requires title and summary;
`conclude` requires summary and nonempty evidence. Omit unused fields.
`peer_message` takes `capability`, `key`, `text`, and optional `to` directly.
Legacy envelopes and JSON-encoded strings are rejected, not silently parsed.
Memory/checkpoint/result tools retain their existing object envelopes.

After two rejected coordination writes per attempt, optional `investigation`
and `peer_message` writes are disabled. The count survives reconnects and
supervisor restarts, appears as `coordinationErrors` on attempts, and is shared
across both tools. Invalid/expired capabilities cannot consume another
attempt's allowance. Schema errors (including those rejected before the SDK
callback) and normal claim conflicts count; unexpected storage/runtime errors
are surfaced rather than treated as model mistakes. `peer.coordination_error`
events record the bounded failures without storing argument values.

Errors include `retryAllowed`: correct once, then stop coordination writes
when false. `peer_updates` exposes the error count and disabled state. Updates,
checkpoints, ordinary memory and result submission remain available; an
optional coordination error is not task failure. This does not bypass
candidate evidence, budgets, fencing, or independent verification. Peers are
instructed to submit a validated complete candidate immediately rather than
repeat coordination/cleanup. The server prevents further mutation; it cannot
prevent a model from spending tokens ignoring an error response.

Messages use a sender-attempt-scoped idempotency key and optional recipient
**task ID**, so addressed messages survive recipient session replacement.
Persist the update cursor and page while `more=true`; each page scans at most
50 events and excludes messages addressed to other tasks. Administrators can
inspect the full journal. Limits are 100 investigations per run and 200
messages per attempt. New SQLite tables are additive; older staged runs retain
their original input fingerprints.

`maxAttempts` counts every peer generation, including candidate freezes and
pause replacements. Intentional freezes do not themselves escalate models;
failed peer attempts can escalate. An exhausted peer need not stop other
useful peers, but exhausted candidate rounds block explicitly. Unselected
patches are retained for inspection, not automatically merged or ranked.

This mode enables parallel investigation and collaboration; it does **not**
establish that more peers are faster or cheaper. Verification freezes and
duplicated context still cost time/tokens. Its orchestration is covered by
local tests. Provider-backed performance must be measured, not inferred from
scripted local-inference success; the initial paid pilot was budget-blocked
despite parallel dispatch and correct code in some isolated workspaces.

### Apply a code result

`run_result` returns `integrationPath`, per-attempt patches, and `patchPath` for
the combined final patch after successful verification. Inspect the worktree
and patch first. From the original repository:

```sh
git apply --check /absolute/path/from/run-result/final.patch
git apply /absolute/path/from/run-result/final.patch
```

No automatic commit, push, deployment, or original-checkout modification is
performed. Concurrent overlapping changes that do not apply cleanly block the
run for inspection; this version does not autonomously resolve merge conflicts.

## MCP tools

The administrator endpoint is `POST /mcp`, protected by
`Authorization: Bearer <control-token>`.

| Tool | Purpose |
|---|---|
| `run_start` | Persist an accepted run; idempotency key rejects changed input |
| `run_list` | Discover recent run IDs |
| `run_status` | Tasks, attempts, lifecycle, reported usage, memory revision |
| `run_events` | Durable event page; pass the returned cursor to continue |
| `run_control` | `pause`, `resume`, `cancel`, or explicitly acknowledged `retry` |
| `run_result` | Verified/partial outputs, checkpoints, worktree and patch paths |
| `memory_query` | Inspect bounded task-scoped facts |

The worker endpoint is `POST /worker-mcp`. Its tool catalog is public only on
loopback, but every data operation requires an unexpired signed capability.

| Tool | Purpose |
|---|---|
| `memory_query` | Retrieve this attempt's run memory |
| `memory_publish` | Publish an observation, hypothesis or decision with evidence |
| `task_checkpoint` | Save summary, completed work, next steps and blockers |
| `plan_submit` | Commander-only final plan; validates required fields and DAG |
| `result_submit` | Worker/verifier final result; validates outcome and evidence |
| `investigation` | Peer-only propose, claim/renew, release or conclude with evidence |
| `work_claim` | Opt-in atomic narrow work acquisition/renewal, or structured next gap |
| `contribution_publish` | Durable partial evidence/validated records; never overall success |
| `peer_message` | Peer-mode durable broadcast or addressed message |
| `peer_updates` | Peer-mode paged events/findings/inbox, board and peer task IDs |

The three collaboration tools require `execution=peers`. Verifiers can read
updates and send messages but cannot change investigation claims.

Only supervisor-accepted independent-verifier output can publish `verified`
facts. That label represents the verifier's evidence-backed judgment, not a
mathematical or security guarantee.

### Agent output contracts

Agents submit actual answer data through `swarm_memory_plan_submit` or
`swarm_memory_result_submit`, using the same scoped capability as memory tools.
Invalid arguments return tool errors to the agent, so it can correct fields
within its existing session. A submission cannot be replaced after acceptance
(identical repeats are idempotent). An `attempt.output_submitted` event records
acceptance; it does not mark the run successful. The supervisor still checks
runtime errors, deadlines, budgets, code patches, and independent verification.

Strict validation remains: no guessed outcomes, evidence, or dependency arrays,
and no arbitrary extra fields. New attempts require a validated submission;
plain final text cannot bypass the tool contract. Plain final JSON remains
supported only for persisted older attempts, and must pass the same contract.
A failed replacement attempt receives
the previous error as corrective feedback and counts against `maxAttempts`.
In-session corrections consume the same persistent time/token budget.
Attempts expose `toolCalls`, `toolErrors`, and `submissionErrors` counters from
saved OpenCode messages, including rejected submission arguments. These count
tool invocations, not individual invalid fields, and are refreshed on inspection.

The pinned OpenCode 1.18.34 binary was observed to return HTTP 400 when reading
messages created with its native `format: json_schema` option. This adapter
therefore uses the MCP submission tools, not that native option.

No MCP sampling or protocol-level background-task support is required.
Generic MCP notifications do **not** wake a finished agent turn. The optional
host-specific bridge below delivers a queued message through VS Code's
authenticated Agent Host endpoint without moving scheduling into the UI.

### Optional VS Code Copilot callback bridge

This bridge is disabled unless `hostBridge` is configured. It targets an
existing **Agent Host Copilot (`copilotcli`)** chat in a running local VS Code
editor. The integration was exercised with VS Code 1.144.0 and AHP 1.1.0.
Only AHP 1.1.0, editor registry schema 2, and owner-authenticated Unix sockets
on macOS/Linux are currently supported. Classic extension-host chats, Claude
hosts, remote/TCP hosts, Windows, archived chats and a closed editor are not
supported. A different editor instance requires a new registration.

Add this optional field to your supervisor configuration, using the actual
VS Code user-data directory (adjust for Insiders or a custom user-data path):

```json
{
  "hostBridge": {
    "registryDir": "/Users/YOU/Library/Application Support/Code/agent-host/local-endpoint/entries",
    "timeoutMs": 5000,
    "deliveryMinutes": 60
  }
}
```

On Linux the usual registry is
`~/.config/Code/agent-host/local-endpoint/entries`; expand `~` to an absolute
path. Restart the supervisor after enabling it. Existing configuration and
runs without `hostBindingId` keep their previous behavior.

Connect your host to the authenticated administrator MCP endpoint as usual.
VS Code example (use an input rather than committing your control token):

```json
{
  "inputs": [{
    "id": "swarm-control-token",
    "type": "promptString",
    "description": "OpenCode Swarm control token",
    "password": true
  }],
  "servers": {
    "swarm": {
      "type": "http",
      "url": "http://127.0.0.1:7331/mcp",
      "headers": { "Authorization": "Bearer ${input:swarm-control-token}" }
    }
  }
}
```

1. Use `host_endpoints` to discover supported live editor instance IDs.
   The installed `code agent ps --json` command identifies existing sessions,
   their `resource`, and nested chat `resource` values. Choose the exact chat
   handling your request; do not guess IDs or target another conversation.
   `code agent endpoints` includes credentials: do not paste its raw output
   into chat or logs.
2. Call `host_register` with flat fields:

   ```json
   {
     "instanceId": "FROM_host_endpoints",
     "session": "ahp-session:/SESSION_UUID",
     "chat": "ahp-chat:/CHAT_UUID",
     "repository": "/absolute/authorised/repository",
     "minutes": 120
   }
   ```

   Registration checks session membership, Copilot provider, canonical
   repository identity and the `allowedRoots` boundary. Keep the returned
   binding `id`. Repeating a registration returns the existing live binding
   without silently extending its authority.
3. Optionally call `host_probe({bindingId,key:"first-probe"})`, then finish
   your host response so the chat can become idle. Do not schedule another
   probe from the callback. Inspect `host_deliveries({bindingId})` afterward.
4. Include `hostBindingId` in the usual `run_start` arguments. The supervisor
   queues one automatic callback per run/status for `succeeded`, `failed`,
   `cancelled` and `blocked`. Repeated polling/restarts do not generate the
   same status callback again; repeated blocks of the same run do not spam
   the host. A callback identifies the run, not a frozen result snapshot:
   always query its current state.
5. During execution, a scoped worker may save facts/checkpoints and call
   `host_notify({capability,key})` for an actionable discovery or blocker.
   Keys deduplicate per attempt, and at most ten progress callbacks are
   accepted per run. Through bridge tools, workers cannot select a chat,
   register hosts, obtain host credentials or inject arbitrary message text. Callbacks do not
   synchronously answer worker questions. Host-managed runs use versioned
   directions and host-owned review as described below.
6. Call `host_revoke({bindingId})` to disable a binding and cancel pending
   messages. `host_bindings` recovers registered target IDs after reconnect.
   Re-register after expiry or editor-instance replacement.

**Delivery and recovery**

- `pending`: waiting for an idle chat, connection or retry. Busy chats are not
  interrupted. Messages are sent through the host's queue so a racing human
  message is not preempted. Pending work retries every 30 seconds; five
  pre-dispatch failures stop as `failed`. Busy checks do not consume retries.
- `sending`: the supervisor persisted dispatch intent before touching the
  host. Each delivery has a stable correlation ID carried in message metadata.
- `delivered`: the host echoed queue acceptance/consumption, or reconciliation
  found the correlation ID in its queue or recent turns. This is **not**
  proof of model execution, successful review, or changes applied.
- `uncertain`: connection loss or supervisor interruption made acceptance
  ambiguous. Recent host state is checked without resending. If the receipt
  cannot be found, ambiguity remains visible; it is never reset to pending.
  Reconciliation covers the recent 50-turn snapshot, not unlimited history.
- `expired`, `cancelled`, `failed`: explicit non-delivery outcomes. An
  uncertain send remains uncertain even after expiry/revocation because
  it may already have reached the host. Revocation cannot retract it.

The callback deadline is the earlier of binding expiry and `deliveryMinutes`
from enqueue. There are at most 100 outstanding pending/sending/uncertain
callbacks across the supervisor. Inspect status and recover manually when
limits or ambiguity block delivery; do not blindly create replacement keys.
Callbacks are processed by `serve`, including when the OpenCode scheduler
reports an error. When embedding the library, call `supervisor.bridge.tick()`
from your own serialized service loop.

**Trust boundary:** administrator MCP access can authorise posting into the
registered chat using the host's normal user-message entrypoint; callback
text clearly labels its automated origin. No approval or authentication
checks are bypassed. Existing host policies still apply. The adapter rereads
private registry credentials for each connection, never persists them in
SQLite, validates file/socket ownership, and does not print authenticated
URLs. This is same-user trusted-machine integration, **not an execution
sandbox**, universal MCP push, exactly-once delivery, or a mechanism to revive
an archived chat or closed application.

The bridge alone does not change planning, verification or patch application.
Opt into the following workflow to give the original host those responsibilities.

### Host-managed planning, steering, review and application

Set `execution: "host"` on `run_start`. The **host agent**, not an OpenCode
commander, inspects the request/repository and writes the dependency-aware plan,
architecture, domain context, constraints and acceptance criteria. The MCP
tool description directs the host to do this during delegation. Planning and
review consume the initiating host conversation's tokens and obey its existing
approval policies; this is not a second model service. Automatic callbacks
still require the supported VS Code host above, not Claude or arbitrary MCP.

Example administrator `run_start` arguments (substitute actual IDs/paths):

```json
{
  "idempotencyKey": "repair-chunks-v1",
  "repository": "/absolute/authorised/git-repository",
  "goal": "Repair chunkArray without changing its public API",
  "acceptance": ["All existing tests pass", "Invalid sizes throw RangeError"],
  "execution": "host",
  "mode": "code",
  "hostBindingId": "REGISTERED_BINDING_UUID",
  "maxAgents": 1,
  "minutes": 10,
  "maxTokens": 60000,
  "host": {
    "context": "Relevant architecture, user intent, domain rules, files and test commands.",
    "maxRepairRounds": 2,
    "autoApply": false,
    "visibleWorkers": false,
    "plan": {
      "tasks": [{
        "key": "repair",
        "title": "Repair and test chunkArray",
        "instructions": "Inspect implementation/tests. Fix ordering and size validation. Run existing tests. Do not edit tests.",
        "dependsOn": [],
        "acceptance": ["Provide reproducible passing test evidence"],
        "tier": "economy"
      }]
    }
  }
}
```

No OpenCode commander/verifier is launched in host mode. Staged and peer modes
remain unchanged. Host mode requires a plan and live matching binding; code
mode requires a clean Git root. Use explicit routes/budgets: existing retry
and model-escalation rules still apply. Reported usage is not a hard billing cap.

Loss of host authority blocks host-managed work and fences active attempts.
After binding expiry or editor replacement, register the new exact chat, call
`host_rebind(runId,previousBindingId,bindingId)`, inspect any blocker, then
explicitly resume/retry. Rebinding preserves the original admission idempotency
fingerprint and candidate history; it cancels only unsent old callbacks, not
uncertain/delivered messages or already-open terminals. It does not resume
work or replay terminal claims by itself.

**Two-way communication**

- Workers save evidence/checkpoints, then use `host_notify` for actionable
  discoveries. Host-managed clarification questions use `host_question` below.
  The host reads `memory_query`, `run_status` and
  `run_events`; worker text is untrusted evidence.
- The host calls `host_direct` with `runId`, `bindingId`, unique `key`,
  `expectedRevision` (initially 0), `text` and `mode`.
- `mode: "checkpoint"` queues cooperative directions. Workers read
  `host_updates(capability)` at the start, checkpoints and before submission,
  then `host_ack(capability,revision)` for the exact revision read. Results
  without the current acknowledgement are refused. Previously submitted
  results are invalidated when directions change.
- `mode: "interrupt"` also fences capabilities immediately. Reconciliation
  aborts old sessions and restarts only after idle is observed. Checkpoints
  survive; partial worktrees remain for inspection, not silent integration.
  Replacements consume existing attempt/time/usage allowances.
- Directions can be queued while paused/blocked, but do not silently resume
  work. The host inspects the blocker and explicitly uses `run_control`
  (`resume` or `retry`). During review, reject the candidate to request repairs.
- Keys are idempotent and revisions reject lost updates. At most 100 directions
  are retained per run. Acknowledgement is not proof of implementation.

**Mid-task questions and automatic continuation**

In host mode a worker calls `host_question` with `capability`, a unique `key`,
`text`, a structured `checkpoint` and optional `waitSeconds`. It then ends its
turn without `result_submit`, a blocked result, or a polling loop. The question,
checkpoint and scoped progress callback are saved atomically. Once the runtime
is idle, the attempt becomes `awaiting_host`; the run and task remain running.
Waiting attempts retain their agent slot but make no inference calls.

The host reads `run_status.host.questions` and answers the exact question:

```json
{
  "runId": "RUN_UUID",
  "bindingId": "LIVE_BINDING_UUID",
  "questionId": "QUESTION_UUID",
  "expectedRevision": 0,
  "text": "Zero sizes must throw RangeError; keep the existing public API."
}
```

Send these arguments to administrator-only `host_reply`, not `host_direct` or
`run_control retry`. The reply is immutable/idempotent and increments the host
revision. After observing the original turn idle, the supervisor sends one
correlated continuation to the **same OpenCode session and worktree**, retaining
partial edits, model, attempt generation, deadlines and cumulative usage. It
does not spend a coding-failure retry or escalate the model.

The continued worker reads `host_updates`, including its correlated replies,
then calls `host_ack` for that exact revision. This changes the question from
`answered` to `acknowledged`; acknowledgement alone is not coding success.
If a still-busy worker reads/acknowledges the reply before ending its initial
turn, it can continue cooperatively without an extra dispatch.

- States are `pending`, `answered`, `acknowledged`, `expired`, `cancelled`.
  Continuation dispatch separately records `dispatching`, `dispatched` or
  `uncertain`. Inspect the question record and run events for failures.
- Default wait is 300 seconds; allowed range is 10-1800 seconds, always clipped
  to the original attempt/run deadlines. Waiting does not pause those clocks.
  Expiry blocks visibly for inspection, even when OpenCode is unavailable.
- Only one unanswered/unacknowledged question per attempt is allowed. At most
  ten questions per run; their callbacks share the existing ten-progress-callback
  allowance with `host_notify`. Reusing a question key with different input,
  stale replies, wrong bindings and early result submission are refused.
- Cancellation, pause, authority loss, explicit interruption and usage limits
  fence continuation. Recovery from those conditions remains explicit; an
  answer never silently revives cancelled/expired work.
- Continuation intent is persisted before POST. Restart/transport uncertainty
  is reconciled against an exact correlation marker in stored user-message
  text. The OpenCode server generates its own ordered message IDs. Missing
  admission evidence blocks rather than blindly resending. The adapter ignores
  old-turn final text/errors when a newer user turn has no assistant response.

This is asynchronous turn-boundary dialogue, not injection into active model
reasoning. Idle-host wake-up still requires the supported authenticated VS Code
bridge. Installed OpenCode is tested with scripted localhost inference and a
scripted host adapter; a real-model mid-task question answered by an actual
resumed Copilot turn has not yet been demonstrated. See [activity](./activity.md)
for the implementation and verification record.

**Pinned review and bounded repairs**

When workers finish, the run remains `running` in phase `reviewing`. The
supervisor pins a Git tree and distinct binary patch with SHA-256 hash, then
queues one `review` callback per candidate. `host_candidate(runId)` exposes
candidate IDs, hashes, review workspace, criteria and worker results.

The host independently inspects the patch and runs acceptance tests, then calls
`host_review` with `runId`, `bindingId`, exact `candidateId` and `patchHash`,
`decision` (`accepted`/`rejected`), nonempty fresh verification `evidence` and
actionable `feedback`. Rejection may also include a dependency-aware
`repairPlan`. Acceptance alone marks the run successful; callback delivery
and worker success cannot do so.

Review refuses changed patches/workspaces, stale candidates, active workers,
missing evidence, revoked/expired bindings or expired assignments. Decisions
are durable, immutable and idempotent. Review tests must not modify tracked
source or add non-ignored files to the pinned workspace.

Rejection retains the integrated snapshot as the fix-forward baseline and
creates new repair tasks. Without a `repairPlan`, one task receives the
feedback/evidence. `maxRepairRounds` defaults to 2 (range 0-5); exhaustion
blocks rather than starting more workers. All rounds share the original
deadline and accumulated usage budget. Old patches and decisions are retained.

**Applying an accepted candidate**

Default `autoApply: false` leaves the original checkout untouched. The host
explicitly calls `host_apply(runId,bindingId,candidateId,patchHash)`, or opts into
`autoApply: true` at admission to invoke the same operation after acceptance.

Application requires the exact accepted tree/hash, unchanged original HEAD
and a clean original index/worktree, including untracked files. It uses
`git apply --index`: **accepted changes are staged**, never committed, pushed
or deployed. Dirty/stale checkouts and symlink/submodule changes are refused,
not stashed, reset or overwritten. A private intent receipt permits idempotent
recovery if mutation succeeded before the database update.

Inspect candidate `application` and `applicationError` separately from coding
acceptance: a successful run can have a failed application. Failures are not
silently retried; resolve the blocker and explicitly call `host_apply`.
An application lock prevents competing swarm applies; stale locks require
manual inspection. Other same-user tools are not locked out: concurrent
external edits cause checks/final-tree validation to fail visibly, without
destructive rollback. This is not OS sandboxing.

### Visible VS Code worker terminals (optional companion)

MCP cannot itself create integrated terminals. The local companion in
[`vscode-extension/`](./vscode-extension) uses the Terminal API to attach to the
**actual existing managed session**, not a second coding agent. It is supplied
as source and is **not globally installed or activated by setup**.

After `npm run build`, open a local trusted window with the companion:

```sh
code --extensionDevelopmentPath=/absolute/path/to/opencode-swarm-mcp/vscode-extension /absolute/authorised/git-repository
```

Register the host chat in that exact window (a new window may have a different
editor instance). Run **OpenCode Swarm: Connect Worker Terminals** from the
Command Palette. Select supervisor URL, exact binding ID, built
`dist/src/cli.js`, configuration file and administrator control token. The
token goes into VS Code SecretStorage, not a settings file. Connect explicitly
on each editor launch; stale chat bindings are never silently reused.

Set `host.visibleWorkers: true` on new assignments. The companion claims
terminal requests through authenticated administrator MCP, then creates a
terminal running the CLI `attach` helper with separate argv entries (no shell
text injection). The helper validates binding/claim and loads the runtime
password locally into child environment, never arguments or terminal text.
`--session`, `--dir` and matching `PWD` target the managed session/worktree;
external plugins are disabled for attachment.

`terminalState` in `run_status` distinguishes `requested`, `claimed`, `opened`
and `failed`; `opened` means **terminal created**, not TUI readiness. Requests
need a connected companion. Uncertain claims are not automatically reopened;
inspect status and any already-open terminal before recovery. Errors stop
polling and show a notification requiring explicit reconnection.
The TUI is interactive: observe there and use `host_direct` for durable steering.
Closing a TUI is not supervisor cancellation; use `run_control`.

The companion is local/trusted-workspace only. Terminal API wiring and CLI
handoff have both mock/shim coverage and an opt-in real GUI smoke test. The
latter launches a disposable VS Code profile, opens a real integrated TUI and
verifies that it fetches the exact local OpenCode session without inference.
It was exercised with the installed VS Code/OpenCode versions above; it does
not globally install the companion or change the normal editor profile.

```sh
npm run build
SWARM_LIVE_OPENCODE=1 node --test dist/test/live-opencode.test.js
SWARM_LIVE_VSCODE=1 node --test dist/test/live-vscode.test.js
```

The first optional test exercises coding, real tools, rejection/repair,
callbacks and accepted patch application with scripted localhost inference,
not paid reasoning. The GUI test starts only an idle generated session and
does not run inference. On non-default installations set `SWARM_VSCODE_BIN`
to the native VS Code application executable (on this macOS installation:
`/Applications/Visual Studio Code.app/Contents/MacOS/Code`).

## Benchmark single OpenCode versus swarm

With both local services running and provider authentication configured:

```sh
cd "/absolute/path/to/opencode-swarm-mcp"
npm run benchmark -- --execute examples/benchmark.json
```

**This explicitly starts paid/provider-backed model work.** The example runs
one paired bug-fix trial, sequentially: one OpenCode `build` session, then one
swarm run, with a 10-minute deadline and 400,000 reported-token budget **per
arm**. Token reporting can lag/overshoot; set provider-side spending limits.
There is no automatic paid retry of the whole experiment.

The runner creates isolated committed Git fixtures under `.swarm-bench/`,
never edits your application checkout, and grades both arms with the same
external deterministic tests. Both start from the exact same fixture commit.
Changing tests/specifications, creating unrelated files, or changing HEAD fails
grading even if tests pass. A model's own success claim is insufficient.

- `range-boundaries`: one small boundary-condition bug (7 independent checks).
- `parallel-utils`: three independent utilities (16 checks), allowing the
  commander to choose independent work; concurrency is not guaranteed.
- `cursor-pagination`: a three-module store/service/client pipeline with
  off-by-one, cursor validation, termination and page-count defects (14 checks).
- `queue-research`: read-only investigation of a queue's configuration,
  idempotency, capability fencing, handoffs, recovery and missing features.
  Its machine-readable answer has 10 factual values and supporting citations:
  21 checks cover answer structure, values and citation support separately.
  The standalone arm uses OpenCode's `plan` agent without shell/edit permission;
  swarm also runs in research mode. The verifier must return the complete
  independently reconstructed answer in its result summary.
  This is a bounded repository-fact benchmark, not an evaluation of general
  prose quality, open-ended architectural advice or internet research.
- `repository-map`: read-only exhaustive source dependency/entry-line audit
  over a clean, explicitly supplied repository. Designed for the public
  NeuroLens Python/Next.js layout, including its `backend/` imports and `@/`
  alias. It clones the pinned commit, not untracked runtime files, uploads,
  credentials, caches or model weights. The corpus is tracked Python/TS/TSX/
  JS/MJS files excluding `tribev2/` and test directories. An external oracle
  uses Python AST and TypeScript parsing without importing/executing target
  code. Per-file dependency and first declaration/line checks are exact;
  this is a large-context static mapping benchmark, not an inference test or
  proof of complete semantic understanding. The reference answer must fit
  the existing 16,000-character result contract.
  Set `structuredContributions:true` with `execution:"peers"` to compare the
  opt-in contribution/assembly workflow against the same standalone objective.
  The contract supplies only record shape and corpus keys, never oracle answers.
  [Example](./examples/benchmark-repository.json) requires an explicit
  `sourceRepository`; all other fixture options must omit it. Only use
  repositories you authorize the configured model provider to process.
- Single uses the strong-tier model by default; `baselineModel` can select an
  explicit connected `providerID`/`modelID`. It uses the managed runtime's
  built-in `build` agent with bounded tool permissions, no nested agents, and no
  personal TUI/client startup time. This is not a measurement of arbitrary
  personal plugins or interactive UI overhead.
- Swarm uses the running supervisor's role/model configuration and includes
  planning, scheduling, integration and independent verification overhead.
  Restart the supervisor after configuration/code changes before comparing.

  To compare equal-peer execution against the same single-session baseline,
  use [examples/benchmark-peers.json](./examples/benchmark-peers.json). Its
  `"execution": "peers"` option is passed to the swarm arm and recorded in the
  report. It is **not executed by setup or tests**. Running
  `npm run benchmark -- --execute examples/benchmark-peers.json` deliberately
  authorizes a new provider-backed pair; the example budget is not guaranteed
  to suffice. Use the same fixture, routes, budgets and oracle when comparing
  staged and peer reports; change order across repeated trials and compare
  time-to-verified-correct-result, not just a model's first success claim.

The private incremental JSON report records correctness/test scores, elapsed
wall time, separate grading time, reported tokens/cost, retries, accepted
submissions, rejected submission calls, general tool errors, model routes,
run/session IDs and per-agent usage. The report also includes the fixture
commit, specification, oracle hash and initial failing score. It retains failed
trials and their usage. Wall time excludes fixture preparation/cloning but
includes admission and stop/drain; grading time is reported separately.
Observed peak concurrency is a one-second sampled lower bound. Costs are
provider-reported estimates, **not subscription invoice charges**.

The runner prints the report path. Inspect it alongside the retained
repositories and the swarm integration worktree/patch. Progress and session IDs
are saved before polling; if stopping fails, the experiment stops before the
next arm and keeps its partial report. Inspect any recorded active run/session
before starting another trial. The local services and artifacts are retained.
Reports also retain final answers, the assignment-prompt source hash, and
event-derived attempt lifetimes/peak active attempts (including preparation,
not just inference). Unsettled lifetimes are listed rather than invented.

The three-task pilot configurations are:
[research](./examples/benchmark-research.json),
[independent repairs](./examples/benchmark-parallel.json), and
[cross-module repair](./examples/benchmark-pagination.json).
Each authorizes one pair only when explicitly executed:

```sh
npm run benchmark -- --execute examples/benchmark-research.json
npm run benchmark -- --execute examples/benchmark-parallel.json
npm run benchmark -- --execute examples/benchmark-pagination.json
```

Together these configurations request six arms at 400,000 reported tokens and
10 minutes each (2.4 million total target tokens; not a hard billing ceiling).
The independent-repair pair runs swarm first to vary order across the pilot.
Reference research answers and a reference pagination fix are tested locally
outside agent checkouts before spending on the pilot. These are still synthetic
repositories, not a substitute for tests on representative real projects.

For meaningful conclusions:

1. Establish correctness on the small fixture before increasing concurrency.
2. Separately test independent multi-file work and dependency-heavy real bugs
   with trustworthy external tests. The built-in fixtures are synthetic smoke
   tests, not representative repository-wide performance benchmarks.
3. After authorizing additional model usage, set `repetitions` to at least 5
   (maximum 20); the runner alternates first-arm order between repetitions.
4. Compare success rate first, then median elapsed time and tokens for correct
   results, while counting all failed-attempt usage/cost. Use more trials before
   reporting tail percentiles or statistical speedup.
5. To isolate orchestration, run both arms with the same model for every role;
   Pro-only versus mixed Pro/Flash measures the whole configured system.
6. Repeat under comparable machine/provider load. The server is warm and
   provider caches/rate limits are uncontrolled. One pair cannot establish a
   general speed or cost advantage.

## Recovery and ownership

- Runs, tasks, attempts, checkpoints and events live in `swarm.db`.
- Each attempt gets its own OpenCode session, deadline, generation and lease.
  Heartbeats renew after a successful runtime observation. An expired lease
  alone never causes blind duplicate dispatch; the runtime is reconciled first.
- The runtime/server must remain supervised separately. Closing the supervisor
  does not deliberately abort workers; restarting it adopts their saved state.
- If an OpenCode process dies, its in-memory run does not magically continue.
  The supervisor observes the saved incomplete session, stops it, and creates a
  successor from the last checkpoint and shared memory.
- A persisted dispatch intent precedes each async POST. If admission cannot be
  established, the run blocks. `retry` acknowledges possible duplicated side
  effects; an HTTP 204 alone is not treated as a completed task.
- MCP readiness is checked before persisting prompt-submission intent.
  `dispatch.preflight_failed` means preparation failed without submitting a
  prompt; `dispatch.uncertain` means the prompt request may have been admitted.
  HTTP failures include method, endpoint, elapsed milliseconds, error type, and
  configured timeout, without response bodies, prompts, or credentials.
- Failed/expired attempts are fenced before abort. No replacement is scheduled
  until the runtime reports idle. A transient failure during abort remains
  durably in `stopping` and is reconciled after restart.
- Deterministic worktree preparation and patch receipts recognize completed
  filesystem work after a restart. Unexpected partial edits block for inspection
  rather than being overwritten.
- The **run deadline never resets** on restart. Reported usage is retained.
  `maxAttempts` bounds attempts per task, including replacements after a pause.
- Pause stops active sessions but keeps queued work/checkpoints. Resume waits
  for stopping work to settle. Cancel is irreversible and rejects subsequent
  worker writes immediately.
- Hard failure, exhausted retries, unresolved permission/question, exceeded
  reported budget, or integration conflict is explicit, never success-shaped.
- Explicitly non-retryable assistant/provider errors block without a duplicate
  attempt. Safe HTTP status and remediation (such as credits, authentication,
  or model ID) are exposed; raw provider bodies and headers remain local.

External commands/services do not generally support exactly-once execution.
Use bounded, idempotent work. Inspect actual side effects before acknowledging
an uncertain retry.

## Run without an open terminal (macOS)

Templates for **both** processes are in [deploy/](./deploy/):

- [com.local.opencode-workers.plist](./deploy/com.local.opencode-workers.plist)
- [com.local.opencode-swarm.plist](./deploy/com.local.opencode-swarm.plist)

Replace **every** `/ABSOLUTE/PATH/...` placeholder. Use the actual Node path
from `command -v node`; put the OpenCode executable's directory in the worker
service PATH. Create the private log directory first. Configure provider
authentication for the user running the services. The wrappers load server
credentials from private files; do not put tokens in the plist.

Copy the edited files into `~/Library/LaunchAgents/`, then:

```sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.local.opencode-workers.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.local.opencode-swarm.plist"
```

To unload, use `launchctl bootout` with the same domain and plist path. These
are per-user, login-session services; a logged-out or sleeping Mac does not
provide an always-on worker. For uninterrupted execution, deploy both services
on an always-on host.

Check `GET /health` with the control bearer token. A healthy response reports
the last completed scheduler tick. HTTP 503 includes the current scheduler
error. Logs and events are explicit but may contain task/repository metadata;
protect and rotate them.

## Safety and current boundaries

- **Trusted workers only.** Worktrees, prompt rules, model roles and OpenCode
  permissions are not OS isolation. Code-mode workers and verifiers can run
  shell commands. A malicious command may bypass command-pattern deny rules or
  access other files reachable by that OS user. Use a dedicated user/container
  with restricted mounts, credentials and egress for untrusted repositories.
- Services bind to loopback. Browser-origin requests and unexpected Host
  headers are rejected. Do not expose either server to a public network.
- The managed OpenCode runtime retains global configuration/provider
  inheritance but disables inherited MCP connections and skips project config
  files. This is connection isolation, not a sandbox: review global plugins,
  instructions, hooks, and Git filters before running. Session permissions deny
  unapproved tools, but plugins and shell execution require trusted configuration.
- Budgets use provider-reported token/cost data. They can lag, may include
  conservative token counting, and may be zero for unpriced models. They are
  **not a guaranteed hard billing cap**; use provider-side spend limits.
  Input context is charged/reported on multiple model turns, not just once per
  task. A 100,000-token run can be too small even for planning plus one retry.
  For a consciously authorized smoke test, consider 300,000–500,000 reported
  tokens and two-agent concurrency, then inspect actual usage. This is not a
  guaranteed sufficient budget or a reason to raise provider billing limits.
- No distributed workers, automatic human approval bridge, vector memory,
  credential-pool rotation, or automatic artifact retention/cleanup is
  implemented. Staged mode keeps its bounded commander DAG; peer mode supports
  dynamic investigations but has no strategic commander or live push messages.
- New successor sessions preserve explicit memory/checkpoints, not hidden
  reasoning or unrecorded progress. Agents must actually save useful handoffs.
- Research verification is another model's independent review. Tests are only
  run if the assigned verifier executes them in code mode.
- Neither the supervisor nor OpenCode can run while the machine is off.
- Worktrees, saved sessions, patches and events are retained for inspection.
  Do not remove active run artifacts. For retired runs, stop both services,
  inspect `git worktree list` in the source repository, remove only the named
  retired worktrees with `git worktree remove`, and back up state before any
  manual cleanup.

Back up the SQLite database consistently using SQLite's backup mechanism, or
stop the supervisor before copying database/WAL files. Keep the signing key
with the backup; changing it invalidates existing worker capabilities.

## Validation

```sh
npm run typecheck
npm test
```

The suite covers durable acceptance, dependency validation, six-agent per-run
and nine-agent global ceilings, model-tier escalation, shared memory,
independent verification, restart adoption, uncertain
dispatch, checkpoints, stale capabilities, pause/cancel, deadlines, budgets,
abort recovery, real MCP client disconnection/reconnection, the OpenCode HTTP
contract, Git isolation, new-file publication and replay-safe integration.
Peer coverage includes equal concurrent dispatch, expiring/exclusive claims,
addressed inbox pagination, rejection/resumption and bounded rounds, stale
capabilities, cancellation during Git awaits, restart replay, and proving that
a losing peer's edits do not enter the verified candidate patch. Captured
malformed string/envelope arguments, one-correction recovery, strict action
fields, the durable shared error ceiling and continued verified completion
after coordination writes are disabled are also covered.

An opt-in test starts a temporary, authenticated copy of installed OpenCode,
checks worker MCP isolation, then completes commander → worker → verifier using
a **localhost simulated inference server**. It deliberately sends malformed
submission arguments once and verifies correction in the same session.
It also runs peers through updates, investigations, messaging and independent
verification using the installed binary.
Only the fixture provider is enabled; no external model is invoked or charged.
The test cleans up its processes and temporary state:

```sh
npm run build
SWARM_LIVE_OPENCODE=1 node --test dist/test/live-opencode.test.js
```

Live multi-model execution still requires your provider configuration and a
deliberately authorized trial. Begin with a short research run and a low
budget before increasing to six or nine agents.

## Source map

- [domain](./src/domain.ts): contracts and plan validation.
- [store](./src/store.ts): SQLite persistence and durable events.
- [supervisor](./src/supervisor.ts): scheduling, ownership, recovery and budgets.
- [peers](./src/peers.ts): investigation leases, durable messages and incremental updates.
- [runtime](./src/runtime.ts): pinned OpenCode HTTP adapter.
- [workspaces](./src/workspaces.ts): isolated trees and patch publication.
- [MCP](./src/mcp.ts): authenticated control and scoped worker tools.
- [CLI](./src/cli.ts): initialization and service lifetimes.

Design references: [Sapper V2](https://github.com/N1nEmAn/sapper-v2) and
[OpenCode 1.18.34](https://github.com/anomalyco/opencode/tree/v1.18.34).

## Experimental native OpenCode activity

The optional companion can show observed worker actions as individually
updating native chat rows. Build the supervisor and experimental extension:

```sh
npm run build
npm run build:vscode-experimental
```

Follow the [experimental setup guide](./vscode-extension/README.md#experimental-native-action-timeline)
to open a trusted local development window with the `chatParticipantAdditions`
and `toolProgress` proposed APIs enabled. Then use `@chaperon /follow` with an
absolute path to a private connection file scoped to an existing authorized
run. The file contains `url`, `token`, `repository`, `bindingId`, and `runId`;
never paste its credential into chat or commit it. The normal companion does
not request proposed APIs.

The viewer polls authenticated `host_view_feed` without inference. Recorded
tool names/states are mapped to native rows by stable observation IDs;
raw command arguments/results and hidden reasoning are not rendered. The
supervisor samples observations, so intermediate states may be missed.
`host_view_runs` and `host_view_feed` are administrator-only and exact-binding
scoped. The sidebar is a companion dependency and can also inspect the feed.

The participant owns its response: it does **not** inject rows into an existing
Copilot response or start automatically from `run_start`. Use another chat to
watch while the initiating host handles delegation and review. It stops for
questions/review, pause/block, terminal state or after 15 minutes. Canceling the
viewer never cancels the worker, authorizes work or accepts a result.

The isolated VS Code integration test uses a labeled fixture feed and a
test-only selectable model that rejects inference:

```sh
SWARM_LIVE_NATIVE_ACTIVITY=1 node --test dist/test/live-native-activity.test.js
```

This verifies native participant dispatch and authenticated polling with zero
model calls, not a real paid OpenCode task, screenshot parity, or automatic
insertion into Copilot. The previous inline MCP App, discovery/authorization
workflow changes and sandbox experiments are not part of this native-only
change.
