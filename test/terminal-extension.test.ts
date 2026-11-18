import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { harness, plan } from "./helpers.js";
import { listenMcp } from "../src/mcp.js";
import type { HostAdapter } from "../src/host-adapter.js";

test("VS Code companion creates a direct argv terminal without shell text or exposed credentials", async () => {
  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  const code = await readFile(new URL("../../vscode-extension/extension.cjs", import.meta.url), "utf8");
  const companionRequire = createRequire(new URL("../../vscode-extension/extension.cjs", import.meta.url));
  runInNewContext(code, { module, require: (name: string) => name === "vscode" ? {} : companionRequire(name), URL });
  const extension = module.exports as {
    workerTerminalOptions(connection: unknown, request: unknown): {
      shellPath: string; shellArgs: string[]; env: Record<string, string>;
    };
  };
  const connection = { url: "http://127.0.0.1:7331/mcp", bindingId: randomUUID(),
    cliPath: "/path with spaces/dist/src/cli.js", configPath: "/path with spaces/swarm.config.json" };
  const request = { attemptId: randomUUID(), claim: randomUUID() };
  const options = extension.workerTerminalOptions(connection, request);
  assert.equal(options.shellPath, "node");
  assert.equal(JSON.stringify(options.shellArgs), JSON.stringify([connection.cliPath, "attach", request.attemptId]));
  assert.equal(options.env.SWARM_CONFIG, connection.configPath);
  assert.equal(options.env.SWARM_TERMINAL_CLAIM, request.claim);
  assert.ok(!JSON.stringify(options).includes("PASSWORD"));
  assert.throws(() => extension.workerTerminalOptions({ ...connection, url: "https://example.com/mcp" }, request), /127.0.0.1/);
  assert.throws(() => extension.workerTerminalOptions(connection, { ...request, attemptId: "; echo bad" }), /Invalid terminal/);
  assert.throws(() => extension.workerTerminalOptions({ ...connection, cliPath: "relative.js" }, request), /absolute/);
});

test("companion polls authenticated MCP, creates one terminal and acknowledges its exact claim", async (t) => {
  const adapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, _text, beforeSend) { beforeSend(); return "delivered"; },
  };
  const h = harness(9, adapter);
  const binding = await h.supervisor.bridge.register({
    instanceId: "editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const run = await h.start({ execution: "host", hostBindingId: binding.id, host: { plan: plan(), visibleWorkers: true } });
  await h.supervisor.tick();
  const http = await listenMcp(h.supervisor, "test-control", 0);
  const commands = new Map<string, () => Promise<void>>();
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const errors: string[] = [];
  const terminals: unknown[] = [];
  const input = [`http://127.0.0.1:${http.port}/mcp`, binding.id, "test-control"];
  const files = ["/local/dist/src/cli.js", "/local/swarm.config.json"];
  const subscriptions: { dispose(): void }[] = [];
  const vscode = {
    workspace: { isTrusted: true }, env: {},
    lm: { registerTool() { return { dispose() {} }; } },
    StatusBarAlignment: { Left: 1 },
    commands: { registerCommand(name: string, callback: () => Promise<void>) {
      commands.set(name, callback); return { dispose() {} };
    }, async executeCommand() {} },
    window: {
      createStatusBarItem() { return { show() {}, dispose() {} }; },
      registerWebviewViewProvider() { return { dispose() {} }; },
      async showInputBox() { return input.shift(); },
      async showOpenDialog() { return [{ fsPath: files.shift() }]; },
      showErrorMessage(message: string) { errors.push(message); },
      createTerminal(options: unknown) { terminals.push(options); return { show() {}, dispose() {} }; },
    },
  };
  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  const code = await readFile(new URL("../../vscode-extension/extension.cjs", import.meta.url), "utf8");
  const companionRequire = createRequire(new URL("../../vscode-extension/extension.cjs", import.meta.url));
  runInNewContext(code, {
    module, require: (name: string) => name === "vscode" ? vscode : companionRequire(name),
    URL, fetch, AbortSignal, setTimeout, clearTimeout,
  });
  t.after(async () => {
    for (const subscription of subscriptions) subscription.dispose();
    await http.close();
    h.cleanup();
  });
  const extension = module.exports as { activate(context: unknown): void };
  extension.activate({
    subscriptions,
    globalState: { get: (key: string) => state.get(key), update: async (key: string, value: unknown) => { state.set(key, value); } },
    secrets: { get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => { secrets.set(key, value); },
      delete: async (key: string) => { secrets.delete(key); } },
  });
  await commands.get("opencodeSwarm.connect")!();
  assert.deepEqual(errors, []);
  assert.equal(terminals.length, 1);
  assert.equal(h.store.attempts(run.id)[0]?.terminalState, "opened");
  assert.equal(h.supervisor.claimHostTerminal(binding.id), null);
  assert.ok(!JSON.stringify(terminals).includes("test-control"));
  await commands.get("opencodeSwarm.disconnect")!();
  assert.equal(secrets.size, 0);
});
