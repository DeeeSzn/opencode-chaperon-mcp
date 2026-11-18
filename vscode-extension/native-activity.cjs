const { randomUUID, createHash } = require("node:crypto");
const { createRunWait, readConnectionFile } = require("./native-run.cjs");

const participantId = "chaperon.activity";

function createActivityRenderer(vscode, stream, runId) {
  const prefix = randomUUID();
  const actions = new Map();
  let summary;
  const text = (value) => new vscode.MarkdownString().appendText(value);
  const push = (action, detached = false) => {
    const part = new vscode.ChatToolInvocationPart("chaperon_observed_action", action.id);
    const label = `Observed OpenCode ${action.tool}: ${action.status}`;
    part.invocationMessage = text(label);
    part.pastTenseMessage = text(detached ? `${label} (viewer detached)` : label);
    part.isConfirmed = true;
    part.isComplete = detached || ["completed", "error"].includes(action.status);
    part.isError = action.status === "error";
    part.enablePartialUpdate = true;
    stream.push(part);
  };
  return {
    accept(feed) {
      if (feed.run.id !== runId) throw new Error("Mismatched native activity run");
      for (const entry of feed.entries) {
        const item = entry?.interaction;
        if (!item || item.runId !== runId || typeof item.id !== "string" || typeof item.kind !== "string" ||
            typeof item.text !== "string") throw new Error("Invalid native activity entry");
        if (item.kind !== "tool-activity") continue;
        const match = /^([^\r\n]{1,200}): (pending|running|completed|error|unknown)$/.exec(item.text);
        if (!match) throw new Error("Invalid observed tool activity");
        const previous = actions.get(item.id);
        if (previous?.tool === match[1] && previous.status === match[2]) continue;
        const action = { id: previous?.id ?? `${prefix}:${createHash("sha256").update(item.id).digest("hex")}`,
          tool: match[1], status: match[2] };
        actions.set(item.id, action);
        push(action);
      }
      const run = feed.run;
      const next = `OpenCode: ${run.status} / ${run.phase}; ${run.activeAgents} active; ${run.pendingQuestions} question(s)`;
      if (next !== summary) { stream.progress(next); summary = next; }
    },
    detach() {
      for (const action of actions.values()) {
        if (!["completed", "error"].includes(action.status)) push(action, true);
      }
    },
  };
}

function registerNativeActivity(vscode, context) {
  if (!context.extension?.packageJSON.chaperonExperimentalNative) return;
  if (typeof vscode.ChatToolInvocationPart !== "function" || !vscode.chat?.createChatParticipant) {
    throw new Error("Experimental Chaperon native activity requires the chatParticipantAdditions proposed API");
  }
  const active = new Set();
  const participant = vscode.chat.createChatParticipant(participantId, async (request, _context, stream, token) => {
    let viewer;
    let renderer;
    try {
      if (!vscode.workspace.isTrusted || vscode.env.remoteName) throw new Error("Native activity requires a trusted local window");
      if (request.command !== "follow") throw new Error("Use @chaperon /follow /absolute/path/to/private-connection.json");
      const path = request.prompt.trim();
      const connection = await readConnectionFile(vscode, path);
      if (token.isCancellationRequested) throw new vscode.CancellationError();
      renderer = createActivityRenderer(vscode, stream, connection.runId);
      stream.markdown("Read-only OpenCode observations. No model calls. Stopping this viewer does not cancel the worker.\n\n");
      viewer = createRunWait(vscode, { durationMs: 900000, onFeed: (feed) => renderer.accept(feed) });
      active.add(viewer);
      const result = await viewer.tool.invoke({ input: {
        connectionFile: path, bindingId: connection.bindingId, runId: connection.runId,
      } }, token);
      const receipt = JSON.parse(result.content[0].value);
      renderer.detach();
      renderer = undefined;
      stream.markdown(`\n\nViewer stopped: **${receipt.reason}**. Worker state: **${receipt.status}**. ` +
        "The host still owns questions, authorization, review and acceptance. " +
        "Run /follow again to reconnect; viewing never resumes or cancels work.");
      return { metadata: { runId: connection.runId, reason: receipt.reason } };
    } catch (error) {
      renderer?.detach();
      if (token.isCancellationRequested) return {};
      const message = error instanceof Error ? error.message : String(error);
      stream.markdown(new vscode.MarkdownString().appendText(`Native activity disconnected: ${message}`).value);
      return { errorDetails: { message: "Native activity disconnected. Reconnect explicitly after resolving the error." } };
    } finally {
      if (viewer) { active.delete(viewer); viewer.dispose(); }
    }
  });
  context.subscriptions.push(
    participant,
    { dispose() { for (const viewer of active) viewer.dispose(); } },
    vscode.commands.registerCommand("opencodeSwarm.followNative", async () => {
      try {
        if (!vscode.workspace.isTrusted || vscode.env.remoteName) throw new Error("Native activity requires a trusted local window");
        const files = await vscode.window.showOpenDialog({
          title: "Select private Chaperon connection file", canSelectMany: false, filters: { JSON: ["json"] },
        });
        if (!files?.[0]) return;
        const path = files[0].fsPath;
        await readConnectionFile(vscode, path);
        await vscode.commands.executeCommand("workbench.action.chat.open", {
          query: `@chaperon /follow ${path}`, isPartialQuery: true, mode: "ask",
        });
      } catch (error) {
        await vscode.window.showErrorMessage(`Chaperon native activity: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );
}

module.exports = { createActivityRenderer, registerNativeActivity, participantId };
