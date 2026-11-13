# Activity record

Updated: 2026-11-13.

## Goal and scope

Build an opt-in MCP supervisor in which the initiating host agent plans and
independently accepts work, while cheaper OpenCode workers implement, test and
debug in isolated workspaces. Preserve shared context, authenticated callbacks,
mid-task questions, visible worker sessions and controlled application of
accepted changes.

This record summarizes the earlier session milestones and the current
question/reply implementation. Earlier results are historical evidence, not
claims that those paid experiments were rerun today.

## Earlier milestones

### 1. Host wake-up feasibility

- Investigated the installed VS Code Agent Host protocol and public Sapper V2
  orchestration source.
- Demonstrated automatic continuation of the same previously idle Copilot
  conversation through an authenticated local host connection.
- The initial experiment used scripted localhost inference, not a coding model.
- Distinguished authenticated host message submission from generic MCP
  notifications: MCP notifications alone do not awaken arbitrary host agents.

### 2. Reusable authenticated bridge

- Added [host-adapter.ts](./src/host-adapter.ts) and
  [host-bridge.ts](./src/host-bridge.ts).
- Implemented exact host/chat registration, repository-scoped authority,
  expiration/revocation, probes, scoped worker notifications and durable
  callback state.
- Persisted send intent and correlation identifiers; ambiguous deliveries are
  reconciled rather than blindly replayed.
- Verified a compiled bridge probe against the actual idle host conversation.
- Kept bridge configuration opt-in; no global installation was enabled.

### 3. Real-model coding trials and directory investigation

- Ran an explicitly authorized bounded MiMo Flash trial against a disposable
  array-chunking fixture. The first worker searched the main workspace instead
  of the fixture and made no fix. Independent tests still failed.
- Traced OpenCode 1.18.34 directory selection to inherited `PWD`, despite the
  runner having set child `cwd`.
- Reproduced stale-PWD behavior with four isolated CLI cases. Corrected the
  experimental runner using explicit `--dir`, matching `PWD` and absolute
  fixture paths.
- A separately authorized second real-model trial repaired the fixture.
  Independent verification passed five visible tests and 727 oracle cases.
- The successful worker was terminated at a post-step token threshold after
  producing passing code/test evidence; this was not a clean worker exit.
  Reported usage budgets were not hard billing caps.
- Its completion used a probe callback, not the later complete scheduled
  host-orchestration lifecycle.

### 4. Host-managed orchestration

- Added opt-in `execution: "host"` with host-authored plans, architecture/domain
  context and acceptance criteria; no worker commander/verifier in this mode.
- Added versioned, idempotent host directions with read-before-ack requirements,
  stale-result invalidation and explicitly fenced interruption.
- Added pinned candidate trees/patch hashes, independent host acceptance,
  immutable review decisions and bounded fix-forward repair rounds.
- Added accepted-patch application with unchanged-HEAD/clean-checkout checks,
  staged application, private intent receipts and explicit error reporting.
  Application never commits, pushes, deploys, stashes or resets user changes.
- Added the [VS Code companion](./vscode-extension) for authenticated direct-argv
  attachment to the exact existing worker session, with SecretStorage and
  at-most-once terminal claims.
- Historical verification passed 103 tests with both installed-OpenCode and
  disposable real-VS-Code integration gates enabled.

## Sapper V2 communication comparison

Inspected public source pinned at
`7b75e6f1f5d5b4ae0c55878b0dd0994d9b08f1fb`.

- Sapper stores shared facts/intents/hints separately from its peer transport.
- Peer registration explicitly maps a name to an authorized tmux pane.
- `send` appends text to a log, pastes it into that pane, then pastes two
  newlines. `capture` reads terminal output, including replies absent from the
  shared log.
- Session/prompt hooks restore graph context at turn boundaries. They do not,
  by themselves, establish idle wake-up or active-reasoning push.
- Three benign isolated probes with mocked tmux confirmed submission sequencing,
  log-before-delivery behavior and rejection of missing targets. No Sapper
  security-testing workflows or model inference were executed.
- REA verified the selected source archive inventory and statically analysed
  the supervisor's compiled JavaScript. The semantic trace was partial and did
  not prove runtime behavior. Python behavior was established by direct source
  inspection and isolated probes, not a claimed JavaScript analysis of Python.

The comparison favored keeping authenticated API transport and explicit
acknowledgements rather than copying terminal keystroke injection. It exposed a
real gap: ordinary questions previously ended as blocked work, requiring
`host_direct` plus explicit retry into another session and consuming the coding
attempt allowance.

## Current implementation: resumable host questions

### Persistent state and tools

- Added typed `HostQuestion` records and an additive SQLite `host_questions`
  table. Existing databases create the table on reopen; no destructive migration.
- Added worker-only `host_question` and administrator-only `host_reply`.
- Questions include stable IDs, run/task/attempt identity, idempotency keys,
  text, checkpoint, timestamps, deadlines, answer/revision, acknowledgement and
  separate continuation-dispatch state.
- Question/checkpoint/callback admission is atomic. Rejected callback admission
  does not leave an orphan question or partially updated checkpoint.
- `run_status.host.questions` exposes authoritative state; `host_updates`
  returns only the calling attempt's question history/replies.
- Host replies advance the existing direction revision, invalidating stale
  submissions. Exact read-before-ack marks replies acknowledged.

### Automatic continuation

1. Worker reads/acknowledges current directions, calls `host_question`, then
   ends the turn without submitting a blocked result or polling.
2. The bridge queues an actionable idle-host callback.
3. Once the original turn is idle, the attempt becomes `awaiting_host`.
   The task/run remain running and retain their agent slot.
4. Host inspects the exact question and calls `host_reply`.
5. After observing idle, the supervisor dispatches one continuation into the
   same OpenCode session and worktree, preserving edits and checkpoint.
6. Worker reads the correlated answer, acknowledges the current revision,
   completes work and submits a candidate for independent host review.

No new coding attempt, model escalation, deadline reset or usage reset occurs.
If the worker already reads/acknowledges an early answer while its initial turn
is busy, it can continue cooperatively without an extra dispatch.

### Bounds, fencing and recovery

- One outstanding question per attempt; ten questions per run.
- Question callbacks share the existing ten-progress-callback allowance.
- Default wait 300 seconds; accepted range 10-1800 seconds, clipped to original
  attempt/run deadlines. Waits do not pause those deadlines.
- Deadline expiry is recorded and blocks visibly even if OpenCode is down.
- Pause, cancellation, binding loss, interruption and reported-usage exhaustion
  fence continuation. Recovery from such blockers remains explicit.
- Persist continuation intent before POST. Reconcile uncertain sends against an
  exact correlation marker in stored user-message text; never blindly replay.
- Let OpenCode generate its ordered message IDs rather than manufacturing IDs
  with unsafe ordering assumptions.
- Ignore old-turn final text/errors when a newer user turn has no response;
  preserve cumulative usage across all session turns.
- Waiting sessions remain claimable/attachable for visible terminals.
- Acknowledgement is receipt evidence, not proof of implementation or acceptance.

### Files changed

- [domain.ts](./src/domain.ts), [store.ts](./src/store.ts):
  question types, persistence and waiting-attempt status.
- [host-control.ts](./src/host-control.ts), [supervisor.ts](./src/supervisor.ts):
  validated question/reply operations, revision acknowledgements, bounded
  waiting, same-session continuation, cancellation and uncertain-send handling.
- [mcp.ts](./src/mcp.ts): scoped tool registration and descriptions.
- [runtime.ts](./src/runtime.ts): worker permission, continuation admission
  evidence and current-turn result selection.
- [prompts.ts](./src/prompts.ts), [host-bridge.ts](./src/host-bridge.ts):
  worker/host protocol guidance and actionable callbacks.
- [cli.ts](./src/cli.ts): allow attachment while awaiting a host reply.
- [host-questions.test.ts](./test/host-questions.test.ts): lifecycle, restart,
  conflict, timeout, fencing, budget, limit and admission-recovery coverage.
- [helpers.ts](./test/helpers.ts), [mcp.test.ts](./test/mcp.test.ts),
  [runtime.test.ts](./test/runtime.test.ts),
  [live-opencode.test.ts](./test/live-opencode.test.ts): simulated runtime,
  actual MCP exchange, stale-turn regressions and installed-CLI integration.
- [README.md](./README.md), [requirements.md](./requirements.md):
  protocol usage, bounds, recovery and verification instructions.

## Current verification

The installed-OpenCode test uses the real CLI/server, MCP tools, isolated Git
worktrees, file edits and Node tests, but scripted localhost inference and a
scripted host adapter. It verifies:

- a file edit before the question survives waiting;
- the question's callback is delivered before completion;
- an exact host reply is read and acknowledged;
- continuation uses the same session and a single attempt even when the
  configured attempt limit is one;
- the worker edits/tests after the answer;
- independent host-side fixture tests pass before candidate acceptance.

Focused tests also cover four consecutive questions without retry consumption,
crash-persisted send intent, pre/post-admission transport failures without
replay, ten-question/progress limits, atomic rollback, pause/cancel/revoke/
interrupt fencing, deadlines, usage budgets and visible-terminal claims.

Verification encountered and resolved two fixture issues: the expected worker
tool inventory needed the new tool; a second code-mode test correctly refused
the first fixture's staged accepted changes. The test now commits that accepted
baseline only inside its disposable fixture repository.

The first full concurrent run passed 119/120 tests; a benchmark failed with
`ENOSPC` on the shared machine. No unrelated files were deleted. A serial run
reduced overlapping temporary fixtures:

```sh
npm run typecheck && npm run build
SWARM_LIVE_OPENCODE=1 SWARM_LIVE_VSCODE=1 node --test --test-concurrency=1 dist/test/*.test.js
```

Result: typecheck/build passed; **120 tests passed, zero failed, zero skipped**,
including installed OpenCode and disposable real-VS-Code GUI integration.

## Remaining boundaries

- Actual idle Copilot wake-up and real-model coding were proven earlier as
  separate experiments. The new full mid-task exchange was verified with
  scripted inference/host handling, not a newly awakened real Copilot turn
  answering a real coding model. That combined live demonstration remains open.
- No paid inference or external model calls ran for this implementation.
- No global extension/configuration installation, persistent helper service,
  user-repository commit/push or deployment was performed. Temporary fixture
  repositories/profiles/processes are cleaned by the integration tests.
- Host wake-up remains specific to supported local VS Code Agent Host Copilot
  on macOS/Linux; this does not add Claude, Windows or remote-host callbacks.
- This is bounded asynchronous turn-boundary dialogue, not injection into
  active model reasoning. Worker output remains untrusted until independent
  host acceptance.
- Accepted-task cost/token/correctness benchmarking and the combined live
  real-model dialogue demonstration remain follow-up work.

## Pre-publication audit

The user requested a security/bug audit before publishing to a new private
GitHub repository, `DeeeSzn/opencode-chaperon-mcp`.

- A read-only security review covered MCP routing, supervisor/host lifecycle,
  runtime, workspaces, the VS Code companion, configuration, scripts, examples
  and dependency manifests.
- The review initially reported that the unauthenticated worker endpoint
  exposed administrator run tools. Direct source verification disproved this:
  the worker-registration branch returns before administrator tool registration.
  The reported HIGH finding was retracted as a false positive, not patched or
  represented as a confirmed vulnerability.
- Added negative MCP calls for all six run-management tools (`run_start`,
  `run_list`, `run_status`, `run_events`, `run_result`, `run_control`), proving
  they cannot be invoked through the worker endpoint, cannot create/cancel
  runs and do not return run data. Existing tests also check the exact worker
  tool inventory and forged/expired capability rejection.
- `npm audit --omit=dev` and `npm audit` each reported zero known
  vulnerabilities in the locked dependencies. This is a point-in-time advisory
  check, not a guarantee of absence of vulnerabilities.
- Reviewed question lifecycle, current-turn result selection, callback identity,
  Git candidate/application guards and terminal handling for concrete bugs.
  No additional confirmed exploitable vulnerability was established in this
  bounded review.
- Expanded ignore rules for environment-file variants and macOS metadata.
  Local configuration, credentials, SQLite state, benchmark output, dependencies
  and compiled builds must remain outside the publication file set.
- Publication uses a new Git repository; no existing project history is
  rewritten. Repository visibility is explicitly private.
- Fresh pre-publication typecheck/build and complete serial verification passed:
  **120 tests passed, zero failed, zero skipped**, including installed OpenCode
  and disposable real-VS-Code GUI integration.
- Scanned the exact 63-file staged publication set for private keys, common
  provider/GitHub credentials, credential-bearing URLs and attempt capabilities:
  no pattern candidates or forbidden local-artifact paths were found.
  `git diff --cached --check` passed. Pattern scanning does not guarantee that
  arbitrary secrets or future vulnerabilities are absent.
- GitHub destination: [DeeeSzn/opencode-chaperon-mcp](https://github.com/DeeeSzn/opencode-chaperon-mcp).
