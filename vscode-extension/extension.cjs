const vscode = require("vscode");
const { isAbsolute } = require("node:path");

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
  let timer;
  let generation = 0;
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
    if (body.error || body.result?.isError) throw new Error("Supervisor refused the terminal request; inspect host binding and run events");
    return JSON.parse(body.result.content[0].text);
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
    const poll = async () => {
      if (current !== generation) return;
      try {
        localTrusted();
        const request = await call(connection, token, "host_terminal_claim", { bindingId: connection.bindingId });
        if (current !== generation) return;
        if (request) {
          let failure;
          try {
            const terminal = vscode.window.createTerminal(workerTerminalOptions(connection, request));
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
        if (current === generation) timer = setTimeout(poll, 2000);
      } catch (error) {
        stop();
        void vscode.window.showErrorMessage(`OpenCode Swarm terminals stopped: ${error.message}. Reconnect explicitly; uncertain claims are not reopened automatically.`);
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
  };
  const disconnect = async () => {
    stop();
    await context.globalState.update("connection", undefined);
    await context.secrets.delete("control-token");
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
  );
  // Connection is explicit on each editor launch; never reuse an old chat binding automatically.
  return { connect, disconnect };
}

module.exports = { activate, validateConnection, workerTerminalOptions };
