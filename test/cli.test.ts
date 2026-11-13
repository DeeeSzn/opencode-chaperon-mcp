import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const exec = promisify(execFile);
test("CLI init protects credentials and daemon lock prevents duplicate schedulers", { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "swarm-cli-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  const cli = resolve("dist/src/cli.js");
  const configPath = join(root, "config.json");
  const env = { ...process.env, HOME: root, SWARM_CONFIG: configPath };
  await exec(process.execPath, [cli, "init"], { cwd: repo, env });
  const initial = await readFile(configPath, "utf8");
  assert.equal((JSON.parse(initial) as { models: unknown }).models, "auto");
  await assert.rejects(exec(process.execPath, [cli, "init"], { cwd: repo, env }), /exist/);
  assert.equal(await readFile(configPath, "utf8"), initial);
  const config = JSON.parse(initial) as { dataDir: string; port: number; models: unknown; opencode: { url: string } };
  const token = (await readFile(join(config.dataDir, "control-token"), "utf8")).trim();
  assert.match(token, /^[a-f0-9]{64}$/);
  const runtime = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/provider")) {
      res.end(JSON.stringify({ all: [{ id: "test", models: { test: {} } }], connected: ["test"], default: { test: "test" } }));
      return;
    }
    res.end(req.url?.startsWith("/mcp") ? '{"swarm_memory":{"status":"connected"}}' : '{"healthy":true,"version":"1.18.34"}');
  });
  await new Promise<void>((ready) => runtime.listen(0, "127.0.0.1", ready));
  t.after(async () => { await new Promise<void>((done) => runtime.close(() => done())); });
  config.opencode.url = `http://127.0.0.1:${(runtime.address() as AddressInfo).port}`;
  config.port = 0;
  const model = { providerID: "test", modelID: "test" };
  config.models = { commander: model, worker: model, verifier: model, strong: model };
  await writeFile(configPath, JSON.stringify(config));
  const doctor = await exec(process.execPath, [cli, "doctor"], { cwd: repo, env });
  assert.match(doctor.stdout, /1\.18\.34/);
  const child = spawn(process.execPath, [cli, "serve"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  let timer: NodeJS.Timeout;
  t.after(async () => {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  });
  const url = await new Promise<string>((ready, reject) => {
    timer = setTimeout(() => reject(new Error(`CLI startup timed out: ${logs}`)), 10000);
    child.once("error", reject);
    child.once("exit", () => reject(new Error(`CLI exited: ${logs}`)));
    child.stderr.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
    child.stdout.on("data", (chunk: Buffer) => {
      logs += chunk.toString();
      const match = /"url":"(http:\/\/127\.0\.0\.1:\d+)\/mcp"/.exec(logs);
      if (match?.[1]) { clearTimeout(timer); ready(match[1]); }
    });
  });
  assert.equal((await fetch(`${url}/health`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  await assert.rejects(exec(process.execPath, [cli, "serve"], { cwd: repo, env }), /already running/);
});
