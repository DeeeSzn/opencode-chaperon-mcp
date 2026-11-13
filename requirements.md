# Requirements and automatic setup

Markdown is a guide, not an executable installer. Run the accompanying
[setup script](./scripts/setup.sh) from this project directory:

```sh
bash scripts/setup.sh
```

Or, if npm is already available:

```sh
npm run setup
```

## What setup does

1. Checks Node.js 24+, npm, and the supported OpenCode version (1.18.34).
2. Installs the project's locked dependencies, including build tools.
3. Builds the TypeScript application.
4. Initializes the local configuration and private credentials if configuration
   does not already exist. Existing configuration and credentials are preserved.

It does not install system tools, change your global OpenCode configuration,
start background services, choose models, or make paid model calls. Rerunning
setup reinstalls project dependencies and rebuilds; it does not reset settings.

## System tools

Install these first if setup reports them missing:

- **Node.js 24+ and npm:** use the official [Node.js installer](https://nodejs.org/en/download)
  or your existing version manager. npm is included with Node.js.
- **OpenCode 1.18.34:** if OpenCode is missing, install the pinned npm release:
  `npm install -g opencode-ai@1.18.34`. Setup refuses to silently replace a
  different existing version.
- **Git:** required for code mode, optional for research mode. On macOS,
  `xcode-select --install` installs Apple's command-line tools, including Git.

No Python requirements file, SQLite server, Sapper installation, tmux, or
Claude Code installation is needed.

The optional [VS Code callback bridge](./README.md#optional-vs-code-copilot-callback-bridge)
requires a running local VS Code Agent Host Copilot chat, AHP 1.1.0, and a
private schema-2 endpoint registry on macOS/Linux. It is disabled by default.
No Python helper or additional service is required for the reusable bridge.

The optional [host-managed workflow](./README.md#host-managed-planning-steering-review-and-application)
uses the original host for planning and acceptance, versioned worker directions
and bounded repairs. Durable clarification questions use worker `host_question`
and administrator `host_reply`, automatically continuing the same session and
worktree without spending a failure retry. Waits are bounded by the original
deadlines and usage budgets; no tmux or new dependency is required.
Automatic callbacks still require the supported VS Code
host. [Visible terminals](./README.md#visible-vs-code-worker-terminals-optional-companion)
also require loading the local VS Code companion and explicitly connecting it.
Setup does not install that extension globally. Accepted-change application is
opt-in, stages changes without committing, and refuses dirty/stale destinations.

## One-time configuration

After setup, edit `swarm.config.json`:

- Set `allowedRoots` to the repositories you authorize.
- New configurations use `"models": "auto"`, following OpenCode's configured
  default model. With no configured model, exactly one connected provider is
  required; otherwise choose explicitly. Run `npm run doctor` to see the routes.
  Existing configurations keep their explicit role models. For OpenCode Go,
  their provider ID must be `opencode-go`, not `openrouter`.
- Keep state outside target repositories and use free local ports.

You can use `SWARM_CONFIG=/absolute/path/to/config.json` for another
configuration. Use that same environment setting for setup and both services.
An existing configuration is preserved, not repaired or validated by setup.

## Test through the OpenCode CLI

From the project directory, start these in separate terminals:

```sh
# Terminal 1
npm run runtime
```

```sh
# Terminal 2
npm start
```

In a third terminal, from the project directory:

```sh
npm run doctor
export SWARM_CONTROL_TOKEN="$(cat "$HOME/.local/share/opencode-swarm/control-token")"
export OPENCODE_CONFIG="$PWD/examples/opencode-control.json"
opencode mcp list
opencode
```

The token path and control configuration above assume the default state
directory and supervisor port 7331. Adjust them if you changed those settings.
These exports apply only to this terminal and its child processes; they do not
permanently edit OpenCode settings.

First ask:

> Use the swarm MCP to list existing runs. Do not start a run yet.

Then try a small authorized task:

> Use swarm_run_start to research /absolute/path/to/approved/repository.
> Explain its architecture with file references and independent verification.
> Use research mode, maxAgents 2, minutes 5, maxTokens 50000, and a fresh
> idempotency key. Return the run ID immediately.

Use `swarm_run_status` and `swarm_run_result` to inspect progress and results.
Real tasks can incur provider charges; reported-usage budgets are not hard
billing caps. Keep both services running until work completes.

## Automated checks without model calls

```sh
npm test
SWARM_LIVE_OPENCODE=1 node --test dist/test/live-opencode.test.js
SWARM_LIVE_VSCODE=1 node --test dist/test/live-vscode.test.js
```

The second command checks installed OpenCode and a complete pipeline with a
localhost simulated inference provider, including a mid-task question, scripted
host reply, same-session continuation, retained file edit and independent test
verification, without calling an external model.
The third opens a disposable VS Code profile and a real integrated OpenCode
terminal attached to an idle generated session, without inference. It requires
a GUI installation; set `SWARM_VSCODE_BIN` for a non-default native executable.
See [README](./README.md) for recovery,
permissions, safety limits, and optional macOS services.

On a disk-constrained machine, run the suite serially to reduce simultaneous
temporary fixtures and GUI profiles:

```sh
npm run typecheck && npm run build
SWARM_LIVE_OPENCODE=1 SWARM_LIVE_VSCODE=1 node --test --test-concurrency=1 dist/test/*.test.js
```

The activity and verification history is in [activity.md](./activity.md).
