import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { harness, plan } from "./helpers.js";
import { listenMcp } from "../src/mcp.js";
import type { HostAdapter } from "../src/host-adapter.js";

test("experimental participant streams a real authenticated feed through VS Code native chat", {
  skip: process.env.SWARM_LIVE_NATIVE_ACTIVITY !== "1", timeout: 90000,
}, async (t) => {
  const adapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, _text, beforeSend) { beforeSend(); return "delivered"; },
  };
  const h = harness(9, adapter);
  t.after(() => h.cleanup());
  const binding = await h.supervisor.bridge.register({
    instanceId: "native-ui-test", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const run = await h.start({ execution: "host", hostBindingId: binding.id, host: { plan: plan() } });
  await h.supervisor.tick();
  const record = { id: "native-fixture-read", runId: run.id, attemptId: null, sender: "worker" as const,
    kind: "tool-activity" as const, text: "read: running", at: Date.now() };
  h.store.interaction(record);
  let polls = 0;
  const originalFeed = h.supervisor.viewerFeed.bind(h.supervisor);
  h.supervisor.viewerFeed = (...args) => {
    polls++;
    if (polls >= (process.env.SWARM_NATIVE_UI_OBSERVE === "1" ? 20 : 3)) {
      h.store.interaction({ ...record, text: "read: completed" });
      const current = h.store.run(run.id);
      current.phase = "reviewing";
      h.store.save("runs", current);
    }
    return originalFeed(...args);
  };
  const mcp = await listenMcp(h.supervisor, "native-ui-fixture", 0);
  t.after(() => mcp.close());
  const descriptor = join(h.root, "private connection.json");
  await writeFile(descriptor, JSON.stringify({
    url: `http://127.0.0.1:${mcp.port}/mcp`, token: "native-ui-fixture",
    repository: h.repo, runId: run.id, bindingId: binding.id,
  }), { mode: 0o600 });
  const profile = join(h.root, "vscode-profile");
  await mkdir(join(profile, "User"), { recursive: true });
  await writeFile(join(profile, "User", "settings.json"), JSON.stringify({
    "telemetry.telemetryLevel": "off", "update.mode": "none",
    "extensions.autoCheckUpdates": false, "extensions.autoUpdate": false,
    "security.workspace.trust.enabled": false,
  }));
  const resultPath = join(h.root, "native-result.json");
  const testPath = join(h.root, "native-extension-test.cjs");
  const extensionPath = join(h.root, "experimental-extension");
  await cp(resolve("dist/vscode-experimental"), extensionPath, { recursive: true });
  const manifestPath = join(extensionPath, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.main = "./fixture.cjs";
  manifest.contributes.languageModelChatProviders = [{ vendor: "chaperon-fixture", displayName: "No-inference fixture" }];
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(join(extensionPath, "fixture.cjs"), `
const vscode = require("vscode");
exports.activate = context => {
  require("./extension.cjs").activate(context);
  let modelCalls = 0;
  context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider("chaperon-fixture", {
    provideLanguageModelChatInformation() {
      return [{ id: "fixture", name: "No-inference fixture", family: "fixture", version: "1",
        maxInputTokens: 4096, maxOutputTokens: 4096, capabilities: { toolCalling: true } }];
    },
    async provideLanguageModelChatResponse() {
      modelCalls++;
      throw new Error("Native activity must never call a model");
    },
    provideTokenCount() { return 0; },
  }));
  return { modelCalls: () => modelCalls };
};
`);
  await writeFile(testPath, `
const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
exports.run = async () => {
  const extension = vscode.extensions.getExtension("local-swarm.opencode-swarm-terminals");
  assert.ok(extension);
  const api = await extension.activate();
  assert.ok(extension.packageJSON.chaperonExperimentalNative);
  assert.equal(typeof vscode.ChatToolInvocationPart, "function");
  const result = await vscode.commands.executeCommand("workbench.action.chat.open", {
    query: ${JSON.stringify(`@chaperon /follow ${descriptor}`)}, blockOnResponse: true, mode: "ask",
    modelSelector: { vendor: "chaperon-fixture", id: "fixture" },
  });
  assert.ok(result && !result.errorDetails, JSON.stringify(result));
  assert.equal(result.metadata?.runId, ${JSON.stringify(run.id)});
  assert.equal(result.metadata?.reason, "host-review");
  assert.equal(api.modelCalls(), 0, "Viewing called a model");
  await fs.writeFile(${JSON.stringify(resultPath)}, JSON.stringify(result));
  ${process.env.SWARM_NATIVE_UI_OBSERVE === "1" ? "await new Promise(resolve => setTimeout(resolve, 10000));" : ""}
};
`);
  const env = { ...process.env };
  for (const key of ["ELECTRON_RUN_AS_NODE", "VSCODE_IPC_HOOK_CLI", "NODE_TEST_CONTEXT"]) delete env[key];
  const editor = spawn(process.env.SWARM_VSCODE_BIN ?? "/Applications/Visual Studio Code.app/Contents/MacOS/Code", [
    "--user-data-dir", profile, "--extensions-dir", join(h.root, "extensions"),
    "--extensionDevelopmentPath", extensionPath, "--extensionTestsPath", testPath,
    "--enable-proposed-api=local-swarm.opencode-swarm-terminals",
    "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-gpu", h.repo,
  ], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (editor.exitCode === null && editor.signalCode === null) {
      const closed = once(editor, "close");
      editor.kill("SIGTERM");
      const timer = setTimeout(() => editor.kill("SIGKILL"), 5000);
      try { await closed; } finally { clearTimeout(timer); }
    }
  });
  let logs = "";
  editor.stdout!.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  editor.stderr!.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  const code = await new Promise<number | null>((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`Native VS Code test timed out: ${logs.slice(-6000)}`)), 65000);
    editor.once("error", (error) => { clearTimeout(timer); reject(error); });
    editor.once("close", (exitCode) => { clearTimeout(timer); done(exitCode); });
  });
  assert.equal(code, 0, logs.slice(-10000));
  const receipt = JSON.parse(await readFile(resultPath, "utf8"));
  assert.equal(receipt.metadata.reason, "host-review");
  assert.ok(polls >= 3, "The native chat request did not poll the actual supervisor");
  assert.equal(h.store.run(run.id).status, "running", "Finishing the viewer must not accept or cancel the run");
  assert.equal(h.store.hostDeliveries(binding.id).length, 0);
});
