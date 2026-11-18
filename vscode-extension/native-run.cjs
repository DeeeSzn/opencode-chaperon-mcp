const { open, realpath } = require("node:fs/promises");
const { constants } = require("node:fs");
const { isAbsolute } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const runToolName = "chaperon_wait_for_run";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

async function readConnection(vscode, input) {
  if (!input || !uuid.test(input.bindingId) || !uuid.test(input.runId) ||
      typeof input.connectionFile !== "string" || !isAbsolute(input.connectionFile)) {
    throw new Error("Specify exact binding/run UUIDs and an absolute private connection file");
  }
  const connection = await readConnectionFile(vscode, input.connectionFile);
  if (connection.bindingId !== input.bindingId || connection.runId !== input.runId) {
    throw new Error("Chaperon connection scope or credential is missing or mismatched");
  }
  return connection;
}

async function readConnectionFile(vscode, path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Select an absolute private connection file");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let connection;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 16384 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) {
      throw new Error("Chaperon connection file must be owned by this user, private (0600), and at most 16 KiB");
    }
    try { connection = JSON.parse(await file.readFile("utf8")); }
    catch { throw new Error("Invalid Chaperon connection JSON"); }
  } finally { await file.close(); }
  if (!connection || !uuid.test(connection.bindingId) || !uuid.test(connection.runId) ||
      typeof connection.repository !== "string" || !isAbsolute(connection.repository) ||
      typeof connection.token !== "string" || !connection.token.trim()) {
    throw new Error("Chaperon connection scope or credential is missing or mismatched");
  }
  let url;
  try { url = new URL(connection.url); } catch { throw new Error("Invalid Chaperon supervisor URL"); }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/mcp" ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Chaperon supervisor must use http://127.0.0.1:PORT/mcp without URL credentials");
  }
  const repository = await realpath(connection.repository);
  const folders = await Promise.all((vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file").map((folder) => realpath(folder.uri.fsPath)));
  if (!folders.includes(repository)) throw new Error("Chaperon connection repository is not open in this window");
  return connection;
}

function createRunWait(vscode, { sleep = delay, request = fetch, now = Date.now, onFeed, durationMs = 60000 } = {}) {
  if (!Number.isInteger(durationMs) || durationMs < 2000 || durationMs > 900000) {
    throw new Error("Chaperon viewer duration must be between 2 seconds and 15 minutes");
  }
  const active = new Set();
  let disposed = false;
  const guard = () => {
    if (disposed) throw new Error("Chaperon run viewer has been disposed");
    if (!vscode.workspace.isTrusted || vscode.env.remoteName) throw new Error("Chaperon run viewer requires a trusted local window");
  };
  return {
    tool: {
      prepareInvocation() {
        guard();
        return { invocationMessage: "Waiting for OpenCode via Chaperon (read-only; up to 60 seconds)" };
      },
      async invoke({ input }, token, progress) {
        guard();
        if (token.isCancellationRequested) throw new vscode.CancellationError();
        const controller = new AbortController();
        active.add(controller);
        const subscription = token.onCancellationRequested(() => controller.abort());
        const deadline = now() + durationMs;
        const timeout = setTimeout(() => controller.abort(new Error("Chaperon viewer deadline exceeded")), durationMs);
        try {
          if (token.isCancellationRequested) controller.abort();
          const connection = await readConnection(vscode, input);
          let polls = 0;
          let after = 0;
          let eventAfter = 0;
          let lastProgress;
          for (;;) {
            guard();
            controller.signal.throwIfAborted();
            const response = await request(connection.url, {
              method: "POST", redirect: "error",
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
              headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
                Authorization: `Bearer ${connection.token}` },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
                params: { name: "host_view_feed", arguments: {
                  bindingId: input.bindingId, runId: input.runId, after, eventAfter, limit: onFeed ? 100 : 1,
                } } }),
            });
            if (!response.ok) throw new Error(`Chaperon supervisor HTTP ${response.status}`);
            const body = await response.json();
            if (body.error || body.result?.isError) throw new Error("Chaperon refused the viewer request; inspect binding and run authority");
            let feed;
            try { feed = JSON.parse(body.result.content[0].text); }
            catch { throw new Error("Invalid Chaperon viewer response"); }
            const run = feed?.run;
            if (!run || run.id !== input.runId || !["queued", "running", "paused", "blocked", "succeeded", "failed", "cancelled"].includes(run.status) ||
                !["planning", "working", "verifying", "reviewing"].includes(run.phase) ||
                !Number.isInteger(run.pendingQuestions) || run.pendingQuestions < 0 ||
                !Number.isInteger(run.activeAgents) || run.activeAgents < 0) {
              throw new Error("Invalid or mismatched Chaperon run summary");
            }
            guard();
            controller.signal.throwIfAborted();
            let more = false;
            if (onFeed) {
              if (!Array.isArray(feed.entries) || !Array.isArray(feed.events) ||
                  !Number.isSafeInteger(feed.cursor) || feed.cursor < after ||
                  !Number.isSafeInteger(feed.eventCursor) || feed.eventCursor < eventAfter ||
                  typeof feed.hasMore !== "boolean" || typeof feed.eventsHaveMore !== "boolean" ||
                  (feed.hasMore && feed.cursor === after) || (feed.eventsHaveMore && feed.eventCursor === eventAfter)) {
                throw new Error("Invalid or stalled Chaperon activity feed");
              }
              await onFeed(feed);
              after = feed.cursor;
              eventAfter = feed.eventCursor;
              more = feed.hasMore || feed.eventsHaveMore;
            }
            const message = `OpenCode: ${run.status} / ${run.phase}; ${run.activeAgents} active; ${run.pendingQuestions} question(s)`;
            if (progress && message !== lastProgress) {
              progress.report({ message });
              lastProgress = message;
            }
            guard();
            controller.signal.throwIfAborted();
            polls++;
            const reason = ["succeeded", "failed", "cancelled"].includes(run.status) ? "terminal" :
              run.pendingQuestions > 0 ? "host-question" : run.phase === "reviewing" ? "host-review" :
              ["blocked", "paused"].includes(run.status) ? run.status :
              now() >= deadline - 2000 ? "still-running" : null;
            if (reason && (!more || now() >= deadline - 2000)) return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify({
              kind: "chaperon-run-wait", bindingId: input.bindingId, runId: input.runId,
              status: run.status, phase: run.phase, pendingQuestions: run.pendingQuestions,
              activeAgents: run.activeAgents, reason, polls,
              instruction: reason === "host-question" ? "Inspect run_status and reply to the exact pending question; do not launch another worker." :
                reason === "host-review" ? "Inspect the pinned candidate and independently verify it before host_review." :
                "Inspect authoritative run state before deciding the next action. Viewing is not acceptance.",
              scope: "Read-only native wait. Canceling stops viewing, not the OpenCode worker. No child rows or persistent background registration.",
            }))]);
            await sleep(more ? 0 : 2000, undefined, { signal: controller.signal });
          }
        } catch (error) {
          if (token.isCancellationRequested || disposed) throw new vscode.CancellationError();
          throw error;
        } finally {
          clearTimeout(timeout);
          subscription.dispose();
          active.delete(controller);
        }
      },
    },
    dispose() { disposed = true; for (const controller of active) controller.abort(); },
  };
}

function registerRunWait(vscode, context) {
  const viewer = createRunWait(vscode);
  context.subscriptions.push(viewer, vscode.lm.registerTool(runToolName, viewer.tool));
}

module.exports = { createRunWait, readConnection, readConnectionFile, registerRunWait, runToolName };
