const { randomBytes } = require("node:crypto");
const { readFile } = require("node:fs/promises");

function dashboardHtml(webview, extensionUri, vscode) {
  const nonce = randomBytes(18).toString("base64");
  const resource = (name) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", name));
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${resource("dashboard.css")}"><title>Chaperon</title></head>
<body>
<header><div class="eyebrow">CHAPERON / LOCAL CONTROL</div><h1>Worker observatory</h1>
<p id="connection" role="status">Disconnected</p>
<div class="toolbar"><button id="connect">Connect</button><button id="import">Open transcript</button><button id="disconnect">Disconnect</button></div></header>
<label for="runs" class="eyebrow">ASSIGNMENT</label><select id="runs" aria-label="Assignment"><option>No runs</option></select>
<section id="summary"><h2 id="goal">No assignment selected</h2><div id="phase"></div><div id="metrics"></div><p id="reason" role="status"></p><div id="tasks"></div></section>
<div class="toolbar"><button id="terminal">Show worker terminal</button><button id="export">Save transcript</button></div>
<nav aria-label="Record view"><button id="conversation" aria-pressed="true">Conversation</button><button id="activity" aria-pressed="false">Activity</button><button id="latest">Latest <span id="unread"></span></button></nav>
<label id="raw-label"><input id="raw" type="checkbox"> Include observable session text / dispatch records</label>
<main id="timeline" aria-label="Recorded interactions" tabindex="0"><p class="empty">Connect to an active supervisor or open a saved conversation.</p></main>
<footer>Explicit exchanges and observed actions. Not private reasoning. Viewing does not authorize execution or apply changes.</footer>
<script nonce="${nonce}" src="${resource("dashboard.js")}"></script></body></html>`;
}

async function readTranscript(path) {
  const file = await readFile(path);
  if (file.length > 10 * 1024 * 1024) throw new Error("Transcript exceeds the 10 MiB viewer limit");
  const value = JSON.parse(file.toString("utf8"));
  if (value.version !== 1 || typeof value.runId !== "string" || typeof value.status !== "string" ||
    !Array.isArray(value.interactions) || !value.interactions.every((item) =>
      item && typeof item.id === "string" && item.runId === value.runId &&
      ["host", "worker", "supervisor"].includes(item.sender) &&
      typeof item.kind === "string" && typeof item.text === "string" && Number.isFinite(item.at))) {
    throw new Error("Not a version 1 Chaperon conversation export");
  }
  return value;
}

function createDashboard(vscode, context, onAction) {
  let view;
  let state = { connection: "Disconnected", runs: [], selectedId: null, interactions: [], events: [], offline: false };
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 20);
  status.command = "opencodeSwarm.show";
  const publish = () => {
    const active = state.runs.reduce((sum, run) => sum + (run.activeAgents ?? 0), 0);
    const pending = state.runs.reduce((sum, run) => sum + (run.pendingQuestions ?? 0), 0);
    const review = state.runs.some((run) => run.status === "running" && run.phase === "reviewing");
    const latest = state.runs[0];
    status.text = state.offline ? "$(book) Chaperon: transcript" :
      state.connection !== "Connected" ? "$(debug-disconnect) Chaperon: disconnected" :
        pending ? `$(comment-discussion) Chaperon: ${pending} question(s)` :
          review ? "$(checklist) Chaperon: host review" :
            active ? `$(sync~spin) Chaperon: ${active} worker(s)` :
              latest ? `$(${["failed", "blocked"].includes(latest.status) ? "warning" : "check"}) Chaperon: ${latest.status}` : "$(check) Chaperon: idle";
    status.tooltip = state.connection;
    status.show();
    if (view?.visible) void view.webview.postMessage({ type: "state", ...state });
  };
  const provider = {
    resolveWebviewView(resolved) {
      view = resolved;
      view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")] };
      view.webview.html = dashboardHtml(view.webview, context.extensionUri, vscode);
      context.subscriptions.push(
        view.webview.onDidReceiveMessage(async (message) => {
          if (!message || typeof message !== "object") return;
          if (message.action === "ready") { publish(); return; }
          if (!["connect", "disconnect", "select", "terminal", "import", "export"].includes(message.action)) return;
          try { await onAction(message); }
          catch (error) { void vscode.window.showErrorMessage(`Chaperon: ${error.message}`); }
        }),
        view.onDidChangeVisibility(publish),
        view.onDidDispose(() => { view = undefined; }),
      );
      publish();
    },
  };
  context.subscriptions.push(status, vscode.window.registerWebviewViewProvider("opencodeSwarm.observatory", provider));
  publish();
  return {
    update(next) { state = { ...state, ...next }; publish(); },
    snapshot() { return state; },
    async show() { await vscode.commands.executeCommand("opencodeSwarm.observatory.focus"); },
  };
}

module.exports = { createDashboard, dashboardHtml, readTranscript };
