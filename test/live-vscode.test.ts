import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { harness, plan } from "./helpers.js";
import { listenMcp } from "../src/mcp.js";
import type { HostAdapter } from "../src/host-adapter.js";

test("isolated VS Code opens an actual integrated TUI attached to the exact managed session", {
  skip: process.env.SWARM_LIVE_VSCODE !== "1", timeout: 90000,
}, async (t) => {
  const adapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, _text, beforeSend) { beforeSend(); return "delivered"; },
  };
  const h = harness(9, adapter);
  const runtimePassword = "a".repeat(64);
  const processes: ChildProcess[] = [];
  t.after(async () => {
    for (const child of processes.reverse()) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        try { await closed; } finally { clearTimeout(timer); }
      }
    }
    h.cleanup();
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env, XDG_CONFIG_HOME: join(h.root, "config"), XDG_DATA_HOME: join(h.root, "data"),
    XDG_CACHE_HOME: join(h.root, "cache"), XDG_STATE_HOME: join(h.root, "state"),
    OPENCODE_CONFIG: "", OPENCODE_CONFIG_DIR: "", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_SERVER_PASSWORD: runtimePassword,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [], mcp: {}, enabled_providers: [] }),
  };
  delete env.NODE_TEST_CONTEXT;
  const backend = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: h.repo, env, stdio: ["ignore", "pipe", "pipe"],
  });
  processes.push(backend);
  let logs = "";
  backend.stderr!.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  const backendUrl = await new Promise<string>((done, reject) => {
    const timer = setTimeout(() => reject(new Error("Local OpenCode startup timed out")), 15000);
    backend.once("error", reject);
    backend.once("close", () => { clearTimeout(timer); reject(new Error("Local OpenCode exited before readiness")); });
    backend.stdout!.on("data", (chunk: Buffer) => {
      logs += chunk.toString();
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(logs);
      if (match) { clearTimeout(timer); done(match[0]); }
    });
  });
  const sessionResponse = await fetch(`${backendUrl}/session?directory=${encodeURIComponent(h.repo)}`, {
    method: "POST",
    headers: { "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`opencode:${runtimePassword}`).toString("base64")}` },
    body: JSON.stringify({ title: "Generated terminal smoke fixture" }),
  });
  assert.equal(sessionResponse.status, 200);
  const session = await sessionResponse.json() as { id: string };
  assert.match(session.id, /^ses_/);
  const requests: string[] = [];
  const upstreams = new Set<ReturnType<typeof httpRequest>>();
  const proxy = createServer((request, response) => {
    requests.push(request.url ?? "/");
    const upstream = httpRequest(new URL(request.url ?? "/", backendUrl), {
      method: request.method, headers: request.headers,
    }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstreams.add(upstream);
    upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    upstream.on("close", () => upstreams.delete(upstream));
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  t.after(async () => {
    for (const upstream of upstreams) upstream.destroy();
    proxy.closeAllConnections();
    await new Promise<void>((done) => proxy.close(() => done()));
  });
  h.config.opencode.url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  await writeFile(join(h.config.dataDir, "opencode-password"), runtimePassword, { mode: 0o600 });
  const binding = await h.supervisor.bridge.register({
    instanceId: "gui-test", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const run = await h.start({ execution: "host", hostBindingId: binding.id, host: { plan: plan(), visibleWorkers: true } });
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  attempt.sessionId = session.id;
  h.store.save("attempts", attempt);
  const mcp = await listenMcp(h.supervisor, "gui-test-control", 0);
  t.after(() => mcp.close());
  const configPath = join(h.root, "swarm.config.json");
  await writeFile(configPath, JSON.stringify(h.config));
  const profile = join(h.root, "vscode-profile");
  await mkdir(join(profile, "User"), { recursive: true });
  await writeFile(join(profile, "User", "settings.json"), JSON.stringify({
    "telemetry.telemetryLevel": "off", "update.mode": "none",
    "extensions.autoCheckUpdates": false, "extensions.autoUpdate": false,
    "security.workspace.trust.enabled": false,
  }));
  const resultPath = join(h.root, "gui-result.json");
  const testPath = join(h.root, "extension-test.cjs");
  const parameters = {
    url: `http://127.0.0.1:${mcp.port}/mcp`, bindingId: binding.id,
    cliPath: resolve("dist/src/cli.js"), configPath,
  };
  await writeFile(testPath, `
const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
exports.run = async () => {
  const extension = vscode.extensions.getExtension("local-swarm.opencode-swarm-terminals");
  assert.ok(extension);
  const api = await extension.activate();
  await api.connect(${JSON.stringify(parameters)}, "gui-test-control");
  const terminal = vscode.window.terminals.find(t => t.name.startsWith("OpenCode worker"));
  assert.ok(terminal, "Integrated worker terminal was not created");
  const pid = await terminal.processId;
  assert.ok(pid > 0);
  await new Promise(resolve => setTimeout(resolve, 6000));
  assert.equal(terminal.exitStatus, undefined, "TUI process exited prematurely");
  await fs.writeFile(${JSON.stringify(resultPath)}, JSON.stringify({ terminalName: terminal.name, pid, active: true }));
  terminal.dispose();
  await api.disconnect();
};
`);
  const editorEnv: NodeJS.ProcessEnv = { ...process.env };
  delete editorEnv.OPENCODE_SERVER_PASSWORD;
  for (const key of ["ELECTRON_RUN_AS_NODE", "VSCODE_IPC_HOOK_CLI", "NODE_TEST_CONTEXT"]) delete editorEnv[key];
  const executable = process.env.SWARM_VSCODE_BIN ??
    "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
  const editor = spawn(executable, [
    "--user-data-dir", profile, "--extensions-dir", join(h.root, "extensions"),
    "--extensionDevelopmentPath", resolve("vscode-extension"), "--extensionTestsPath", testPath,
    "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-gpu", h.repo,
  ], { env: editorEnv, stdio: ["ignore", "pipe", "pipe"] });
  processes.push(editor);
  let editorLogs = "";
  editor.stdout!.on("data", (chunk: Buffer) => { editorLogs += chunk.toString(); });
  editor.stderr!.on("data", (chunk: Buffer) => { editorLogs += chunk.toString(); });
  const code = await new Promise<number | null>((done, reject) => {
    const timer = setTimeout(() => { editor.kill("SIGTERM"); reject(new Error("Isolated VS Code test timed out")); }, 60000);
    editor.once("error", (error) => { clearTimeout(timer); reject(error); });
    editor.once("close", (exitCode) => { clearTimeout(timer); done(exitCode); });
  });
  assert.equal(code, 0, editorLogs.slice(-5000));
  const result = JSON.parse(await readFile(resultPath, "utf8")) as { active: boolean };
  assert.equal(result.active, true);
  assert.equal(h.store.attempt(attempt.id).terminalState, "opened");
  assert.ok(requests.some((path) => path.includes(`/session/${session.id}`)),
    `TUI did not fetch its exact session: ${JSON.stringify(requests.slice(-30))}`);
});
