const vscode = require("vscode");
const { isAbsolute } = require("node:path");
const { writeFile } = require("node:fs/promises");
const { createDashboard, readTranscript } = require("./dashboard.cjs");
const { registerNativeProbe } = require("./native-tool.cjs");
const { registerRunWait } = require("./native-run.cjs");
const { registerNativeActivity } = require("./native-activity.cjs");

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function validateConnection(connection) {
  const url = new URL(connection.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    url.username || url.password || url.pathname !== "/mcp" || url.search || url.hash) {
    throw new Error("Use http://127.0.0.1:PORT/mcp without credentials");
  }
  if (!uuid.test(connection.bindingId) || !isAbsolute(connection.cliPath) || !isAbsolute(connection.configPath)) {
    throw new Error("Select an exact host binding and absolute local CLI/config paths");
  }
  return connection;
}

function workerTerminalOptions(connection, request) {
  validateConnection(connection);
  if (!uuid.test(request.attemptId) || !uuid.test(request.claim)) throw new Error("Invalid terminal claim");
  return {
    name: `OpenCode worker ${request.attemptId.slice(0, 8)}`,
    shellPath: "node",
    shellArgs: [connection.cliPath, "attach", request.attemptId],
    env: {
      SWARM_CONFIG: connection.configPath, SWARM_HOST_BINDING: connection.bindingId,
      SWARM_TERMINAL_CLAIM: request.claim,
    },
    isTransient: true,
  };
}

function activate(context) {
  registerNativeProbe(vscode, context);
  registerRunWait(vscode, context);
  registerNativeActivity(vscode, context);
  let timer;
  let generation = 0;
  let selectedId;
  let cursor = 0;
  let eventCursor = 0;
  const interactions = new Map();
  const events = new Map();
  const terminals = new Map();
  const resetFeed = (runId) => {
    selectedId = runId;
    cursor = 0;
    eventCursor = 0;
    interactions.clear();
    events.clear();
  };
  const stop = () => { generation++; clearTimeout(timer); };
  const localTrusted = () => {
    if (!vscode.workspace.isTrusted || vscode.env.remoteName) throw new Error("Worker terminals require a trusted local VS Code window");
  };
  const call = async (connection, token, name, args) => {
    const response = await fetch(connection.url, {
      method: "POST", signal: AbortSignal.timeout(10000),
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    if (!response.ok) throw new Error(`Supervisor HTTP ${response.status}`);
    const body = await response.json();
    if (body.error || body.result?.isError) throw new Error(`Supervisor refused ${name}; inspect host binding and run events`);
    return JSON.parse(body.result.content[0].text);
  };
  const dashboard = createDashboard(vscode, context, async (message) => {
    if (message.action === "select") {
      if (!dashboard.snapshot().runs.some((run) => run.id === message.runId)) throw new Error("Select a displayed assignment");
      resetFeed(message.runId);
      dashboard.update({ selectedId, interactions: [], events: [], syncing: true });
    } else if (message.action === "terminal") {
      const run = dashboard.snapshot().runs.find((run) => run.id === selectedId);
      const terminal = run?.workers?.map((worker) => terminals.get(worker.id)).find(Boolean);
      if (!terminal || !vscode.window.terminals.includes(terminal)) throw new Error("No attached terminal in this window. Enable host.visibleWorkers on admission; closed/uncertain claims are not replayed.");
      terminal.show(true);
    } else {
      await vscode.commands.executeCommand(`opencodeSwarm.${message.action}`);
    }
  });
  const importTranscript = async (path) => {
    localTrusted();
    if (!path) {
      const files = await vscode.window.showOpenDialog({ title: "Open Chaperon conversation export", canSelectMany: false, filters: { JSON: ["json"] } });
      if (!files?.[0]) return;
      path = files[0].fsPath;
    }
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Select an absolute local transcript path");
    const record = await readTranscript(path);
    stop();
    resetFeed(record.runId);
    for (const item of record.interactions) interactions.set(item.id, item);
    dashboard.update({
      connection: "Saved transcript / offline", offline: true, syncing: false, selectedId,
      runs: [{ id: record.runId, goal: "", status: record.status }],
      interactions: [...interactions.values()], events: [],
    });
    await dashboard.show();
  };
  const exportTranscript = async () => {
    localTrusted();
    const state = dashboard.snapshot();
    const run = state.runs.find((run) => run.id === selectedId);
    if (!run || state.syncing) throw new Error("Wait for the selected conversation to finish loading");
    const file = await vscode.window.showSaveDialog({ title: "Save Chaperon transcript (new file only)", filters: { JSON: ["json"] } });
    if (!file) return;
    await writeFile(file.fsPath, JSON.stringify({
      version: 1, runId: run.id, status: run.status,
      scope: "Viewed explicit exchanges and observed session text/tool activity; not private reasoning or the entire host chat.",
      privacy: "Known live credentials are redacted; arbitrary sensitive text may remain. Review before sharing.",
      interactions: state.interactions,
    }, null, 2), { flag: "wx", mode: 0o600 });
    void vscode.window.showInformationMessage("Chaperon transcript saved. Review sensitive text before sharing.");
  };
  const start = async () => {
    stop();
    localTrusted();
    const saved = context.globalState.get("connection");
    if (!saved) return;
    const connection = validateConnection(saved);
    const token = await context.secrets.get("control-token");
    if (!token) throw new Error("Connect again to supply the administrator control token");
    const current = generation;
    resetFeed(undefined);
    dashboard.update({ connection: "Connecting", offline: false, runs: [], selectedId: null, interactions: [], events: [], syncing: true });
    const poll = async () => {
      if (current !== generation) return;
      try {
        localTrusted();
        const runs = await call(connection, token, "host_view_runs", { bindingId: connection.bindingId });
        if (current !== generation) return;
        if (!runs.some((run) => run.id === selectedId)) resetFeed(runs[0]?.id);
        let hasMore = false;
        if (selectedId) {
          const requestedId = selectedId;
          const feed = await call(connection, token, "host_view_feed", {
            bindingId: connection.bindingId, runId: requestedId, after: cursor, eventAfter: eventCursor, limit: 100,
          });
          if (current !== generation) return;
          if (requestedId === selectedId) {
            for (const entry of feed.entries) interactions.set(entry.interaction.id, entry.interaction);
            for (const event of feed.events) events.set(event.seq, event);
            cursor = feed.cursor;
            eventCursor = feed.eventCursor;
            hasMore = feed.hasMore || feed.eventsHaveMore;
            const index = runs.findIndex((run) => run.id === selectedId);
            runs[index] = feed.run;
          } else hasMore = true;
        }
        dashboard.update({ connection: "Connected", runs, selectedId, syncing: hasMore,
          interactions: [...interactions.values()], events: [...events.values()] });
        const request = await call(connection, token, "host_terminal_claim", { bindingId: connection.bindingId });
        if (current !== generation) return;
        if (request) {
          let failure;
          try {
            const terminal = vscode.window.createTerminal(workerTerminalOptions(connection, request));
            terminals.set(request.attemptId, terminal);
            context.subscriptions.push(terminal);
            terminal.show(true);
          } catch (error) {
            failure = error instanceof Error ? error.message : String(error);
          }
          await call(connection, token, "host_terminal_ack", {
            bindingId: connection.bindingId, attemptId: request.attemptId, claim: request.claim,
            ...(failure ? { error: failure.slice(0, 2000) } : {}),
          });
          if (failure) throw new Error(failure);
        }
        if (current === generation) timer = setTimeout(poll, hasMore ? 0 : 2000);
      } catch (error) {
        if (current !== generation) return;
        stop();
        dashboard.update({ connection: `Disconnected: ${error.message}`, syncing: false });
        void vscode.window.showErrorMessage(`Chaperon monitoring stopped: ${error.message}. Reconnect explicitly; uncertain claims are not reopened automatically.`);
      }
    };
    await poll();
  };
  const connect = async (connection, token) => {
    localTrusted();
    validateConnection(connection);
    if (typeof token !== "string" || !token.trim()) throw new Error("Administrator control token is required");
    await context.secrets.store("control-token", token);
    await context.globalState.update("connection", connection);
    await start();
    await dashboard.show();
  };
  const disconnect = async () => {
    stop();
    await context.globalState.update("connection", undefined);
    await context.secrets.delete("control-token");
    dashboard.update({ connection: "Disconnected", syncing: false });
  };
  context.subscriptions.push(
    { dispose: stop },
    vscode.commands.registerCommand("opencodeSwarm.connect", async () => {
      try {
        localTrusted();
        const url = await vscode.window.showInputBox({ prompt: "Supervisor MCP URL", value: "http://127.0.0.1:7331/mcp" });
        if (!url) return;
        const bindingId = await vscode.window.showInputBox({ prompt: "Exact host binding ID returned by host_register" });
        if (!bindingId) return;
        const cli = await vscode.window.showOpenDialog({ title: "Select built dist/src/cli.js", canSelectMany: false });
        if (!cli?.[0]) return;
        const config = await vscode.window.showOpenDialog({ title: "Select swarm.config.json", canSelectMany: false });
        if (!config?.[0]) return;
        const connection = validateConnection({ url, bindingId, cliPath: cli[0].fsPath, configPath: config[0].fsPath });
        const token = await vscode.window.showInputBox({ prompt: "Supervisor administrator control token", password: true });
        if (!token) return;
        await connect(connection, token);
      } catch (error) { void vscode.window.showErrorMessage(`OpenCode Swarm: ${error.message}`); }
    }),
    vscode.commands.registerCommand("opencodeSwarm.disconnect", disconnect),
    vscode.commands.registerCommand("opencodeSwarm.show", () => dashboard.show()),
    vscode.commands.registerCommand("opencodeSwarm.import", async (path) => {
      try { await importTranscript(path); }
      catch (error) { void vscode.window.showErrorMessage(`Chaperon: ${error.message}`); }
    }),
    vscode.commands.registerCommand("opencodeSwarm.export", async () => {
      try { await exportTranscript(); }
      catch (error) { void vscode.window.showErrorMessage(`Chaperon: ${error.message}`); }
    }),
  );
  // Connection is explicit on each editor launch; never reuse an old chat binding automatically.
  return { connect, disconnect, importTranscript, snapshot: () => dashboard.snapshot() };
}

module.exports = { activate, validateConnection, workerTerminalOptions };
