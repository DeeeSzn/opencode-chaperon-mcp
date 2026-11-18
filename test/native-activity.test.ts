import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
interface Row {
  toolName: string; toolCallId: string; invocationMessage: { value: string };
  pastTenseMessage: { value: string }; isComplete: boolean; isError: boolean; enablePartialUpdate: boolean;
}
interface Feed {
  run: { id: string; status: string; phase: string; activeAgents: number; pendingQuestions: number };
  entries: { interaction: { id: string; runId: string; kind: string; text: string } }[];
}
const { createActivityRenderer, registerNativeActivity } = require("../../vscode-extension/native-activity.cjs") as {
  createActivityRenderer(vscode: unknown, stream: unknown, runId: string): { accept(feed: Feed): void; detach(): void };
  registerNativeActivity(vscode: unknown, context: unknown): void;
};
function setup() {
  const rows: Row[] = [];
  const progress: string[] = [];
  const vscode = {
    MarkdownString: class {
      value = "";
      appendText(value: string) { this.value += value.replace(/[\\`*_{}[\]()#+.!]/g, "\\$&"); return this; }
    },
    ChatToolInvocationPart: class { constructor(public toolName: string, public toolCallId: string) {} },
  };
  const stream = { push(row: Row) { rows.push(row); }, progress(message: string) { progress.push(message); } };
  const renderer = createActivityRenderer(vscode, stream, "run-1");
  const feed: Feed = {
    run: { id: "run-1", status: "running", phase: "working", activeAgents: 1, pendingQuestions: 0 },
    entries: [],
  };
  const action = (id: string, text: string) => ({ interaction: { id, runId: "run-1", kind: "tool-activity", text } });
  return { rows, progress, renderer, feed, action };
}

test("native activity upserts actual observations, preserves parallel rows and escapes untrusted labels", () => {
  const { rows, progress, renderer, feed, action } = setup();
  renderer.accept({ ...feed, entries: [action("read-1", "read: running"), action("read-2", "read: running")] });
  const first = rows[0]!.toolCallId;
  const second = rows[1]!.toolCallId;
  assert.notEqual(first, second);
  assert.equal(rows[0]!.isComplete, false);
  renderer.accept({ ...feed, entries: [action("read-1", "read: running")] });
  assert.equal(rows.length, 2, "Unchanged replay is not a new native row");
  renderer.accept({ ...feed, entries: [action("read-1", "read: completed"), action("read-2", "read: error")] });
  assert.equal(rows[2]!.toolCallId, first);
  assert.equal(rows[3]!.toolCallId, second);
  assert.equal(rows[2]!.isComplete, true);
  assert.equal(rows[3]!.isError, true);
  assert.ok(rows.every((row) => row.enablePartialUpdate && row.toolName === "chaperon_observed_action"));
  renderer.accept({ ...feed, entries: [action("injection", "[click](command:unsafe): completed")] });
  assert.match(rows.at(-1)!.invocationMessage.value, /\\\[click\\\]/);
  assert.equal(progress.length, 1);
});

test("native activity excludes transcripts, marks detach honestly, and rejects malformed scope or states", () => {
  const { rows, renderer, feed, action } = setup();
  renderer.accept({ ...feed, entries: [
    { interaction: { id: "secret", runId: "run-1", kind: "session-text", text: "RAW_PRIVATE_TEXT" } },
    action("active", "bash: running"), action("done", "read: completed"),
  ] });
  renderer.detach();
  assert.equal(rows.length, 3);
  assert.equal(rows[2]!.isComplete, true);
  assert.match(rows[2]!.pastTenseMessage.value, /running.*viewer detached/);
  assert.doesNotMatch(JSON.stringify(rows), /RAW_PRIVATE_TEXT/);
  assert.throws(() => renderer.accept({ ...feed, run: { ...feed.run, id: "another" } }), /Mismatched/);
  assert.throws(() => renderer.accept({ ...feed, entries: [action("x", "bash: invented")] }), /Invalid observed/);
  assert.throws(() => renderer.accept({ ...feed, entries: [{ interaction: { ...action("x", "read: running").interaction, runId: "another" } }] }), /Invalid native/);
});

test("stable companion never accesses proposed APIs; experimental build requires them explicitly", async () => {
  registerNativeActivity({}, { subscriptions: [] });
  assert.throws(() => registerNativeActivity({}, { extension: { packageJSON: { chaperonExperimentalNative: true } } }), /proposed API/);
  const manifest = JSON.parse(await readFile(new URL("../../vscode-extension/package.json", import.meta.url), "utf8"));
  assert.equal(manifest.enabledApiProposals, undefined);
  assert.equal(manifest.chaperonExperimentalNative, undefined);
  assert.ok(manifest.files.includes("native-activity.cjs"));
});

test("native follow command prepares a path-only draft without submitting or exposing credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chaperon-native-command-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "private connection.json");
  await writeFile(path, JSON.stringify({
    bindingId: randomUUID(), runId: randomUUID(), repository: root,
    token: "PRIVATE_ADMIN_TOKEN", url: "http://127.0.0.1:7331/mcp",
  }), { mode: 0o600 });
  let command: (() => Promise<void>) | undefined;
  const calls: unknown[] = [];
  const vscode = {
    workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }] }, env: {},
    ChatToolInvocationPart: class {},
    chat: { createChatParticipant() { return { dispose() {} }; } },
    commands: {
      registerCommand(name: string, handler: () => Promise<void>) {
        assert.equal(name, "opencodeSwarm.followNative");
        command = handler;
        return { dispose() {} };
      },
      async executeCommand(...args: unknown[]) { calls.push(args); },
    },
    window: {
      async showOpenDialog() { return [{ fsPath: path }]; },
      async showErrorMessage(message: string) { assert.fail(message); },
    },
  };
  registerNativeActivity(vscode, { extension: { packageJSON: { chaperonExperimentalNative: true } }, subscriptions: [] });
  assert.ok(command);
  await command();
  assert.deepEqual(calls, [["workbench.action.chat.open", {
    query: `@chaperon /follow ${path}`, isPartialQuery: true, mode: "ask",
  }]]);
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE_ADMIN_TOKEN/);
});
