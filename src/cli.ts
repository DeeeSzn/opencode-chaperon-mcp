#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, writeFile, open, unlink, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { z } from "zod";
import { pathToFileURL } from "node:url";
import { canonicalRepository, parseConfig } from "./config.js";
import { Store } from "./store.js";
import { OpenCodeRuntime } from "./runtime.js";
import { GitWorkspaces } from "./workspaces.js";
import { Supervisor } from "./supervisor.js";
import { listenMcp } from "./mcp.js";
import { errorMessage } from "./domain.js";

export async function workerMcpOverrides(cwd: string, env: NodeJS.ProcessEnv): Promise<Record<string, { enabled: false }>> {
  const directory = await mkdtemp(join(tmpdir(), "swarm-config-"));
  try {
    const output = join(directory, "resolved.json");
    const file = await open(output, "wx", 0o600);
    try {
      // OpenCode can exit before a large piped stdout flushes. A file descriptor
      // preserves the complete config; keep it private and delete it afterwards.
      const child = spawn("opencode", ["debug", "config"], {
        cwd, env, timeout: 30000, stdio: ["ignore", file.fd, "ignore"],
      });
      await new Promise<void>((done, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          if (code === 0 && !signal) done();
          else reject(new Error("Config resolver failed"));
        });
      });
    } finally { await file.close(); }
    const stdout = await readFile(output, "utf8");
    const resolved = z.object({ mcp: z.record(z.string(), z.unknown()).optional() }).parse(JSON.parse(stdout) as unknown);
    return Object.fromEntries(Object.keys(resolved.mcp ?? {})
      .filter((name) => name !== "swarm_memory").map((name) => [name, { enabled: false as const }]));
  } catch {
    // Resolved configuration and subprocess output can contain credentials.
    throw new Error("Cannot resolve worker OpenCode configuration within 30s; check opencode debug config locally (output may contain secrets)");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function acquireLock(directory: string): Promise<() => Promise<void>> {
  const path = join(directory, "supervisor.lock");
  let file;
  try {
    file = await open(path, "wx", 0o600);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    const pid = Number((await readFile(path, "utf8")).trim());
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Invalid lock file ${path}; inspect it manually`);
    try {
      process.kill(pid, 0);
    } catch (probe) {
      if (!(probe instanceof Error && "code" in probe && probe.code === "ESRCH")) throw probe;
      await unlink(path);
      return acquireLock(directory);
    }
    throw new Error(`Supervisor already running (PID ${pid})`);
  }
  await file.writeFile(String(process.pid));
  await file.close();
  return async () => {
    if ((await readFile(path, "utf8")).trim() === String(process.pid)) await unlink(path);
  };
}

async function secretFile(path: string): Promise<string> {
  try {
    const value = (await readFile(path, "utf8")).trim();
    if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(`Invalid secret file: ${path}`);
    return value;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    const value = randomBytes(32).toString("hex");
    await writeFile(path, `${value}\n`, { flag: "wx", mode: 0o600 });
    return value;
  }
}

async function init(configPath: string): Promise<void> {
  const dataDir = join(homedir(), ".local", "share", "opencode-swarm");
  const config = {
    dataDir, allowedRoots: [process.cwd()], port: 7331,
    opencode: { url: "http://127.0.0.1:4096", expectedVersion: "1.18.34" },
    models: "auto",
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await secretFile(join(dataDir, "control-token"));
  await secretFile(join(dataDir, "capability-key"));
  await secretFile(join(dataDir, "opencode-password"));
  console.log(`Created ${configPath}. Set allowedRoots. Models follow OpenCode's configured default, or require an unambiguous connected provider.`);
  console.log(`Control credential: ${join(dataDir, "control-token")} (not printed).`);
}

export async function main(): Promise<void> {
  const command = process.argv[2] ?? "serve";
  const configPath = resolve(process.env.SWARM_CONFIG ?? "swarm.config.json");
  if (command === "init") { await init(configPath); return; }
  if (!["serve", "runtime", "doctor", "attach"].includes(command)) {
    throw new Error("Usage: node dist/src/cli.js [init|serve|runtime|doctor|attach ATTEMPT_ID]");
  }
  const config = parseConfig(JSON.parse(await readFile(configPath, "utf8")) as unknown, dirname(configPath));
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  if (!process.env[config.opencode.passwordEnv]) {
    process.env[config.opencode.passwordEnv] = await secretFile(join(config.dataDir, "opencode-password"));
  }
  if (command === "attach") {
    const id = z.string().uuid().parse(process.argv[3]);
    const bindingId = z.string().uuid().parse(process.env.SWARM_HOST_BINDING);
    const claim = z.string().uuid().parse(process.env.SWARM_TERMINAL_CLAIM);
    const store = new Store(config.dataDir);
    let workspace: string;
    let sessionId: string;
    try {
      const attempt = store.attempt(id);
      const run = store.run(attempt.runId);
      const binding = store.hostBinding(bindingId);
      if (run.input.hostBindingId !== bindingId || !binding.active || binding.expiresAt <= Date.now() ||
        attempt.terminalClaim !== claim || !["claimed", "opened"].includes(attempt.terminalState ?? "") ||
        !["dispatching", "running", "awaiting_host"].includes(attempt.status) || run.status !== "running" ||
        !attempt.workspace || !attempt.sessionId) throw new Error("Worker terminal is no longer authorised or active");
      canonicalRepository(run.input.repository, config);
      workspace = attempt.workspace;
      sessionId = attempt.sessionId;
    } finally { store.close(); }
    const url = new URL(config.opencode.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("Visible workers require a local managed runtime");
    const child = spawn("opencode", ["attach", url.href, "--pure", "--session", sessionId, "--dir", workspace], {
      cwd: workspace, stdio: "inherit",
      env: {
        ...process.env, PWD: workspace,
        OPENCODE_SERVER_PASSWORD: process.env[config.opencode.passwordEnv]!,
        OPENCODE_SERVER_USERNAME: config.opencode.username,
      },
    });
    await new Promise<void>((done, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (code === 0 || signal === "SIGTERM") done();
        else reject(new Error(`Worker terminal exited (${code ?? signal}); managed work remains independent`));
      });
    });
    return;
  }
  if (command === "runtime") {
    const url = new URL(config.opencode.url);
    if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") {
      throw new Error("Managed runtime requires an http://127.0.0.1:<port> URL");
    }
    if (config.port === 0) throw new Error("Managed runtime requires a fixed supervisor port");
    const home = join(config.dataDir, "runtime-home");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const workerConfig = z.object({
      mcp: z.object({ swarm_memory: z.object({ url: z.string() }).passthrough() }).passthrough(),
    }).passthrough().parse(JSON.parse(await readFile(new URL("../../examples/opencode-workers.json", import.meta.url), "utf8")) as unknown);
    workerConfig.mcp.swarm_memory.url = `http://127.0.0.1:${config.port}/worker-mcp`;
    const workerConfigPath = join(config.dataDir, "workers.json");
    await writeFile(workerConfigPath, `${JSON.stringify(workerConfig, null, 2)}\n`, { mode: 0o600 });
    const workerEnv = {
      ...process.env,
      OPENCODE_CONFIG: workerConfigPath,
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_SERVER_PASSWORD: process.env[config.opencode.passwordEnv]!,
      OPENCODE_SERVER_USERNAME: config.opencode.username,
    };
    const overrides = await workerMcpOverrides(home, workerEnv);
    workerEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify({ mcp: overrides });
    console.log(JSON.stringify({ event: "runtime.mcp_isolation", disabled: Object.keys(overrides) }));
    const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", url.port || "80"], {
      cwd: home, stdio: "inherit",
      env: workerEnv,
    });
    const stop = () => { child.kill("SIGTERM"); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await new Promise<void>((resolveExit, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          if (code === 0 || signal === "SIGTERM") resolveExit();
          else reject(new Error(`OpenCode runtime exited (${code ?? signal})`));
        });
      });
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    return;
  }
  if (command === "doctor") {
    const runtime = new OpenCodeRuntime(config.opencode);
    const workspace = canonicalRepository(resolve(process.argv[3] ?? process.cwd()), config);
    const started = Date.now();
    const health = await runtime.health();
    const models = await runtime.resolveModels(config.models, workspace);
    await runtime.preflight(workspace);
    console.log(JSON.stringify({ runtime: health, models, workspace, workerMcp: "ready", elapsedMs: Date.now() - started,
      allowedRoots: config.allowedRoots, dataDir: config.dataDir }));
    return;
  }
  if (JSON.stringify(config.models).includes("REPLACE_")) throw new Error("Configure actual provider/model IDs first");
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const release = await acquireLock(config.dataDir);
  let store: Store | undefined;
  try {
    const token = await secretFile(join(config.dataDir, "control-token"));
    const key = await secretFile(join(config.dataDir, "capability-key"));
    store = new Store(config.dataDir);
    const runtime = new OpenCodeRuntime(config.opencode);
    const supervisor = new Supervisor(store, config, runtime,
      new GitWorkspaces(config.dataDir), key);
    const http = await listenMcp(supervisor, token, config.port);
    let stopping = false;
    let timer: NodeJS.Timeout | undefined;
    let inFlight: Promise<void> = Promise.resolve();
    let modelsReady = false;
    const loop = async () => {
      if (stopping) return;
      try {
        if (!modelsReady) {
          await runtime.health();
          config.models = await runtime.resolveModels(config.models, process.cwd());
          console.log(JSON.stringify({ event: "supervisor.models_resolved", models: config.models }));
          modelsReady = true;
        }
        await supervisor.tick();
        http.setTickError(null);
      } catch (error) {
        const message = errorMessage(error);
        http.setTickError(message);
        console.error(JSON.stringify({ level: "error", event: "scheduler.tick.failed", error: message }));
      } finally {
        try { await supervisor.bridge.tick(); }
        catch (error) {
          console.error(JSON.stringify({ level: "error", event: "host.bridge.tick.failed", error: errorMessage(error) }));
        }
        if (!stopping) timer = setTimeout(() => { inFlight = loop(); }, config.tickMs);
      }
    };
    inFlight = loop();
    console.log(JSON.stringify({ event: "supervisor.listening", url: `http://127.0.0.1:${http.port}/mcp` }));
    await new Promise<void>((resolveStop) => {
      const shutdown = () => { resolveStop(); };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    stopping = true;
    if (timer) clearTimeout(timer);
    await inFlight;
    await http.close();
  } finally {
    store?.close();
    await release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}
