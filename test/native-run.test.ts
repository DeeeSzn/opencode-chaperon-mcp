import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { chmod, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { checkpoint, harness, plan } from "./helpers.js";
import { listenMcp } from "../src/mcp.js";
import type { HostAdapter } from "../src/host-adapter.js";

const require = createRequire(import.meta.url);
interface Token {
  isCancellationRequested: boolean;
  onCancellationRequested(callback: () => void): { dispose(): void };
}
interface Input { connectionFile: string; bindingId: string; runId: string }
type Sleep = (ms: number, value: undefined, options: { signal: AbortSignal }) => Promise<void>;
interface Feed {
  run: { id: string; status: string; phase: string; activeAgents: number; pendingQuestions: number };
  entries: { interaction: { id: string; runId: string; kind: string; text: string } }[];
  cursor: number; eventCursor: number; hasMore: boolean; eventsHaveMore: boolean;
}
interface Options {
  sleep?: Sleep; now?: () => number; request?: typeof fetch;
  durationMs?: number; onFeed?: (feed: Feed) => void | Promise<void>;
}
const { createRunWait, readConnection, runToolName } = require("../../vscode-extension/native-run.cjs") as {
  runToolName: string;
  readConnection(vscode: unknown, input: Input): Promise<unknown>;
  createRunWait(vscode: unknown, options?: Options): {
    tool: {
      prepareInvocation(): unknown;
      invoke(options: { input: Input }, token: Token, progress?: { report(value: { message: string }): void }): Promise<{ content: { value: string }[] }>;
    };
    dispose(): void;
  };
};
class CancellationError extends Error {}
const adapter: HostAdapter = {
  async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
  async deliver(_target, _id, _text, beforeSend) { beforeSend(); return "delivered"; },
};
function cancellation() {
  const callbacks = new Set<() => void>();
  const token: Token = { isCancellationRequested: false, onCancellationRequested(callback) {
    callbacks.add(callback); return { dispose() { callbacks.delete(callback); } };
  } };
  return { token, callbacks, cancel() { token.isCancellationRequested = true; for (const callback of callbacks) callback(); } };
}
async function setup(t: TestContext) {
  const h = harness(9, adapter);
  const http = await listenMcp(h.supervisor, "native-run-test-token", 0);
  t.after(async () => { await http.close(); h.cleanup(); });
  const binding = await h.supervisor.bridge.register({
    instanceId: "native-run-test", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const run = await h.start({ execution: "host", hostBindingId: binding.id, host: { plan: plan() } });
  await h.supervisor.tick();
  const connection = { url: `http://127.0.0.1:${http.port}/mcp`, token: "native-run-test-token",
    repository: h.repo, runId: run.id, bindingId: binding.id };
  const input = { connectionFile: join(h.root, "native-connection.json"), bindingId: binding.id, runId: run.id };
  await writeFile(input.connectionFile, JSON.stringify(connection), { mode: 0o600 });
  const vscode = {
    workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: h.repo } }] }, env: {},
    CancellationError,
    LanguageModelToolResult: class { constructor(public content: unknown[]) {} },
    LanguageModelTextPart: class { constructor(public value: string) {} },
  };
  return { h, input, vscode, connection };
}

test("native real-run tool is declared, activated and included in the package", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../vscode-extension/package.json", import.meta.url), "utf8"));
  const tool = manifest.contributes.languageModelTools.find((item: { name: string }) => item.name === runToolName);
  assert.deepEqual(tool.inputSchema.required, ["connectionFile", "bindingId", "runId"]);
  assert.ok(manifest.files.includes("native-run.cjs"));
  assert.ok(manifest.activationEvents.includes(`onLanguageModelTool:${runToolName}`));
});

test("native wait polls actual authenticated MCP and yields to host review without accepting it", async (t) => {
  const { h, input, vscode } = await setup(t);
  let waits = 0;
  const viewer = createRunWait(vscode, { sleep: async (ms) => {
    assert.equal(ms, 2000);
    waits++;
    const run = h.store.run(input.runId);
    run.phase = "reviewing";
    h.store.save("runs", run);
  } });
  const source = cancellation();
  const result = await viewer.tool.invoke({ input }, source.token);
  const receipt = JSON.parse(result.content[0]!.value);
  assert.equal(waits, 1);
  assert.equal(receipt.polls, 2);
  assert.equal(receipt.reason, "host-review");
  assert.equal(receipt.status, "running");
  assert.equal(source.callbacks.size, 0);
  assert.doesNotMatch(JSON.stringify(receipt), /native-run-test-token|Bearer|connectionFile/);
  viewer.dispose();
});

test("native wait distinguishes terminal, blocked, paused, questions and bounded waiting", async (t) => {
  const { h, input, vscode } = await setup(t);
  for (const status of ["succeeded", "failed", "cancelled", "blocked", "paused"] as const) {
    const run = h.store.run(input.runId);
    run.status = status;
    h.store.save("runs", run);
    const viewer = createRunWait(vscode);
    const result = JSON.parse((await viewer.tool.invoke({ input }, cancellation().token)).content[0]!.value);
    assert.equal(result.status, status);
    assert.equal(result.reason, ["succeeded", "failed", "cancelled"].includes(status) ? "terminal" : status);
    viewer.dispose();
  }
  const run = h.store.run(input.runId);
  run.status = "running";
  h.store.save("runs", run);
  let time = 0;
  const bounded = createRunWait(vscode, { now: () => time, sleep: async () => { time += 2000; } });
  const result = JSON.parse((await bounded.tool.invoke({ input }, cancellation().token)).content[0]!.value);
  assert.equal(result.reason, "still-running");
  assert.equal(result.polls, 30);
  bounded.dispose();
  const attempt = h.store.attempts(input.runId)[0]!;
  const capability = h.supervisor.capability(attempt);
  const updates = h.supervisor.hostUpdates(capability);
  h.supervisor.hostAcknowledge(capability, updates.revision);
  const pending = h.supervisor.hostQuestion({ capability, key: "size", text: "Should size zero throw?", checkpoint, waitSeconds: 300 });
  const question = createRunWait(vscode);
  assert.equal(JSON.parse((await question.tool.invoke({ input }, cancellation().token)).content[0]!.value).reason, "host-question");
  assert.equal(h.store.hostQuestion(pending.id).state, "pending");
  question.dispose();
});

test("native wait refuses unsafe connection files, scope and repositories", async (t) => {
  const { input, vscode, connection } = await setup(t);
  await chmod(input.connectionFile, 0o644);
  await assert.rejects(readConnection(vscode, input), /private/);
  await chmod(input.connectionFile, 0o600);
  const link = input.connectionFile + ".link";
  await symlink(input.connectionFile, link);
  await assert.rejects(readConnection(vscode, { ...input, connectionFile: link }));
  await assert.rejects(readConnection(vscode, { ...input, bindingId: randomUUID() }), /mismatched/);
  await assert.rejects(readConnection({ ...vscode, workspace: { workspaceFolders: [] } }, input), /not open/);
  await writeFile(input.connectionFile, JSON.stringify({ ...connection, url: "https://example.com/mcp" }));
  await assert.rejects(readConnection(vscode, input), /127.0.0.1/);
});

test("native wait surfaces connection errors and rejects malformed or wrong-run results", async (t) => {
  const { input, vscode } = await setup(t);
  for (const request of [
    async () => new Response("", { status: 401 }),
    async () => new Response(JSON.stringify({ result: { isError: true } })),
    async () => new Response(JSON.stringify({ result: { content: [{ text: '{"run":{}}' }] } })),
    async () => new Response("not JSON"),
  ]) {
    const viewer = createRunWait(vscode, { request });
    const source = cancellation();
    await assert.rejects(viewer.tool.invoke({ input }, source.token));
    assert.equal(source.callbacks.size, 0);
    viewer.dispose();
  }
});

test("native wait cancels in-flight HTTP and refuses untrusted windows", async (t) => {
  const { input, vscode } = await setup(t);
  const source = cancellation();
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const viewer = createRunWait(vscode, { request: async (_url, options) => {
    entered();
    return await new Promise<Response>((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  } });
  const result = viewer.tool.invoke({ input }, source.token);
  await ready;
  source.cancel();
  await assert.rejects(result, CancellationError);
  assert.equal(source.callbacks.size, 0);
  viewer.dispose();
  const blocked = createRunWait({ ...vscode, workspace: { isTrusted: false } });
  await assert.rejects(blocked.tool.invoke({ input }, cancellation().token), /trusted/);
});

test("native wait disposal aborts pending polls without canceling the worker", async (t) => {
  const { h, input, vscode } = await setup(t);
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const source = cancellation();
  const viewer = createRunWait(vscode, { sleep: async (_ms, _value, options) => {
    entered();
    await new Promise<void>((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  } });
  const result = viewer.tool.invoke({ input }, source.token);
  await ready;
  viewer.dispose();
  await assert.rejects(result, CancellationError);
  assert.equal(source.callbacks.size, 0);
  assert.equal(h.store.run(input.runId).status, "running");
});

test("experimental native feed drains terminal pages, uses durable cursors and reports proposed progress", async (t) => {
  const { h, input, vscode } = await setup(t);
  const run = h.store.run(input.runId);
  run.status = "succeeded";
  h.store.save("runs", run);
  for (let index = 0; index < 205; index++) {
    h.store.interaction({ id: `action-${index}`, runId: run.id, attemptId: null, sender: "worker",
      kind: "tool-activity", text: "read: completed", at: index });
  }
  const pages: Feed[] = [];
  const reports: string[] = [];
  const viewer = createRunWait(vscode, {
    onFeed: (feed) => { pages.push(feed); },
    sleep: async (ms) => { assert.equal(ms, 0); },
  });
  const result = await viewer.tool.invoke({ input }, cancellation().token, {
    report: ({ message }) => { reports.push(message); },
  });
  assert.equal(JSON.parse(result.content[0]!.value).reason, "terminal");
  assert.equal(pages.length, 3);
  assert.equal(pages.flatMap((page) => page.entries).filter((entry) => entry.interaction.kind === "tool-activity").length, 205);
  assert.ok(pages[1]!.cursor > pages[0]!.cursor);
  assert.equal(reports.length, 1, "Identical status does not spam native progress");
  assert.match(reports[0]!, /succeeded/);
  viewer.dispose();
});

test("experimental feed replays action updates without raw transcript progress", async (t) => {
  const { h, input, vscode } = await setup(t);
  const record = { id: "observed-read", runId: input.runId, attemptId: null, sender: "worker" as const,
    kind: "tool-activity" as const, text: "read: running", at: 1 };
  h.store.interaction(record);
  const states: string[] = [];
  const viewer = createRunWait(vscode, {
    onFeed: (feed) => { states.push(...feed.entries.filter((entry) => entry.interaction.id === record.id).map((entry) => entry.interaction.text)); },
    sleep: async () => {
      h.store.interaction({ ...record, text: "read: completed" });
      const run = h.store.run(input.runId);
      run.phase = "reviewing";
      h.store.save("runs", run);
    },
  });
  assert.equal(JSON.parse((await viewer.tool.invoke({ input }, cancellation().token)).content[0]!.value).reason, "host-review");
  assert.deepEqual(states, ["read: running", "read: completed"]);
  viewer.dispose();
});

test("experimental feed rejects malformed or stalled pages and rendering failures", async (t) => {
  const { input, vscode } = await setup(t);
  const run = { id: input.runId, status: "running", phase: "working", pendingQuestions: 0, activeAgents: 1 };
  for (const feed of [
    { run },
    { run, entries: [], events: [], cursor: 0, eventCursor: 0, hasMore: true, eventsHaveMore: false },
    { run, entries: [], events: [], cursor: -1, eventCursor: 0, hasMore: false, eventsHaveMore: false },
  ]) {
    const viewer = createRunWait(vscode, {
      onFeed() { assert.fail("Malformed feed reached renderer"); },
      request: async () => new Response(JSON.stringify({ result: { content: [{ text: JSON.stringify(feed) }] } })),
    });
    await assert.rejects(viewer.tool.invoke({ input }, cancellation().token), /Invalid or stalled/);
    viewer.dispose();
  }
  const viewer = createRunWait(vscode, { onFeed() { throw new Error("Renderer unavailable"); } });
  await assert.rejects(viewer.tool.invoke({ input }, cancellation().token), /Renderer unavailable/);
  viewer.dispose();
  assert.throws(() => createRunWait(vscode, { durationMs: 900001 }), /15 minutes/);
});
