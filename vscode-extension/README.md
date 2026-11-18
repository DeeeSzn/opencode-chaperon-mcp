# Chaperon Observatory

Monitor Chaperon-managed OpenCode workers in a theme-aware VS Code sidebar.
This extension is local/trusted-workspace only.

- **Chaperon: Connect Supervisor**: supply the loopback supervisor MCP URL,
  exact registered host binding, built CLI/config paths and administrator
  control token. The token is stored in VS Code SecretStorage.
- **Chaperon: Show Observatory**: open the Activity Bar view with assignment,
  worker/task status, conversation and activity. The status bar links here.
- **Chaperon: Open Saved Conversation**: view a version 1 Chaperon dialogue
  export offline. This stops monitoring, not workers.
- **Chaperon: Save Viewed Conversation**: export loaded interactions to a new
  private JSON file. Review sensitive text before sharing.

Connect explicitly each editor launch. The sidebar polls the supervisor
without inference or host wake-up callbacks. Reconnect after binding expiry;
stale authority is not silently reused.

Conversation shows recorded assignments and imported exchanges. Additional
observable session text is opt-in. Activity shows tool names/states and
lifecycle names, not private reasoning or raw tool arguments/results.

Set `host.visibleWorkers: true` when admitting a new assignment to also open
an integrated terminal attached to its actual OpenCode session. **Show worker
terminal** focuses an already-open terminal; closed/uncertain claims are not
replayed automatically. Closing the sidebar or terminal does not cancel work.

Viewing does not authorize execution, accept results or apply changes.

## Native chat delivery probe

Enable **Chaperon Native Activity Probe** in chat's tool picker, then ask the
agent to invoke `#chaperonNativeActivityProbe`. The extension must be installed
and loaded in a trusted, local window. This uses VS Code's language-model tool
API, not the MCP App or the supervisor connection.

The invocation remains pending for 30 seconds while six deterministic in-memory
chunk cases run (18 assertions), then returns a JSON receipt. No model calls,
network, file changes or OpenCode processes occur inside the probe. The host
model may still use tokens to select the tool and summarize its result.
Canceling the chat request stops the probe; unloading the extension aborts it.

Observe the actual running/completed row and cancellation in the current chat.
After completion, reopen the chat to check restored presentation. A receipt
proves execution, not visual fidelity. This experiment does not register idle
background work, spawn native child rows or resume a pending invocation after
an extension-host restart. Those capabilities require separate verification.

## Following a real run in native chat

The host can invoke `#chaperonWaitForRun` with exact `bindingId`, `runId` and
`connectionFile` arguments. It polls the real supervisor's authenticated,
binding-scoped `host_view_feed` and keeps one native invocation pending for up
to 60 seconds. It returns immediately for a host question, candidate review,
blocked/paused or terminal run. The host must then handle the actual dialogue
or review; completion of the viewer does not mean the worker succeeded.

The initiating host prepares a user-owned private (0600, not symlinked) JSON
file containing `url`, `token`, `repository`, `bindingId`, and `runId`, and
removes it after the trial. The URL must be a loopback `/mcp` endpoint and the
repository must be open in this trusted local window. Keep this file out of
source control. Only its path, never its credential, belongs in tool arguments.
The descriptor uses the administrator token internally; it is not a new
limited-permission server credential. The implementation only calls the
read-only viewer endpoint, ignores transcript content, and returns status.

This tool neither requires the sidebar connection nor starts paid inference.
Canceling the tool or unloading the extension stops polling, **not the worker**.
It does not create per-action file/terminal rows or keep a finished chat turn
active. Polling is code, not inference; repeated host turns may still consume
tokens. A supervisor must already be running with an exact live host binding.

## Experimental native action timeline

The opt-in build adds an `@chaperon` chat participant using the
`chatParticipantAdditions` and `toolProgress` proposed APIs in VS Code 1.144.
The normal companion does not request these proposals or register this
participant. Build the experimental copy without modifying the stable manifest:

```sh
npm run build:vscode-experimental
```

In a separate development window, load that copy with proposed APIs enabled:

```sh
code --new-window \
  --extensionDevelopmentPath="/absolute/path/to/opencode-swarm-mcp/dist/vscode-experimental" \
  --enable-proposed-api=local-swarm.opencode-swarm-terminals \
  /absolute/authorised/git-repository
```

Use a compatible VS Code build (Insiders is the supported route for proposed
API development). Proposed APIs are unstable; do not publish this experimental
build to the Marketplace. This build has the same extension ID as the normal
companion; use one or the other in a given window. No setup script changes
editor startup arguments or installs/enables extensions automatically.

Prepare the same private connection file described above for an existing,
authorized run. Choose **Chaperon: Follow Run in Native Chat (Experimental)**,
select the file, and submit the prepared prompt, or enter:

```text
@chaperon /follow /absolute/path with spaces/private-connection.json
```

The entire text after `/follow` is the path; do not add shell quoting. File
contents (including the token) are never put into the prompt. VS Code still
requires an available selected chat model to dispatch a participant request,
but this participant never calls that model. It streams read-only observations
for up to 15 minutes without further host/model turns. Keep the descriptor
available until the viewer connects; remove temporary descriptors after use.

Observed tool actions appear as native `ChatToolInvocationPart` rows, updated
by stable IDs as they change state. Concurrent actions remain separate.
Labels explicitly say **Observed OpenCode**: they are observations of work
performed in OpenCode, not tools executed by this viewer. Only recorded tool
names/states are shown, never raw arguments, results, commands, file paths,
transcripts or hidden reasoning. Markdown in worker tool names is escaped.
The supervisor samples activity, so intermediate states can be missed.

The participant owns its response stream. It **cannot insert these rows into
an already-running Copilot participant's response**, and an MCP server cannot
silently create this response from `run_start`. Start the viewer explicitly in
another chat to watch while the original Copilot chat handles delegation,
questions and reviews. In an existing Copilot response, `#chaperonWaitForRun`
can report native run-status progress when the experimental proposal is
enabled, but it is still one bounded tool invocation, not this action timeline.

The viewer drains final pages and stops for host questions/review, pause/block,
terminal run state or its deadline. Unfinished rows are marked **viewer
detached**, preserving their last observed worker state rather than inventing
completion. Stopping chat, closing the window or unloading the extension stops
viewing, not the worker. Errors are explicit. Re-run `/follow` to reconnect and
replay recorded actions into a new response. Completed rows belong to chat
history; a pending viewer does not automatically resume after restart.

Verification:

```sh
npm run build
npm run build:vscode-experimental
node --test dist/test/native-activity.test.js dist/test/native-run.test.js
SWARM_LIVE_NATIVE_ACTIVITY=1 node --test dist/test/live-native-activity.test.js
```

The live test uses an isolated profile, real authenticated supervisor transport,
a labeled worker-activity fixture, and a test-only selectable model that rejects
inference. It checks participant completion and zero model calls. It does not
run a paid OpenCode task, prove automatic insertion into Copilot, or certify
all native file-chip/diff/terminal presentations.

API references (matched during investigation to installed VS Code commit
`2c33b50b16c472efe58357d1d2a8a5414bc23fbf`):

REA MCP statically analyzed the installed extension-host JavaScript bundle;
version-matched upstream source confirmed the proposed-API gates and native
partial-update conversion. This was read-only analysis, not a VS Code patch.

- [Chat tool invocation parts and partial updates](https://github.com/microsoft/vscode/blob/2c33b50b16c472efe58357d1d2a8a5414bc23fbf/src/vscode-dts/vscode.proposed.chatParticipantAdditions.d.ts)
- [Tool progress proposal](https://github.com/microsoft/vscode/blob/2c33b50b16c472efe58357d1d2a8a5414bc23fbf/src/vscode-dts/vscode.proposed.toolProgress.d.ts)
- [Proposed API enablement and distribution limits](https://code.visualstudio.com/api/advanced-topics/using-proposed-api)
