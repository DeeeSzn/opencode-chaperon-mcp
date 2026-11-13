import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseConfig } from "../src/config.js";
import type { Model, Role, Run, Attempt, Plan } from "../src/domain.js";
import { planSchema, resultSchema } from "../src/domain.js";
import { Store } from "../src/store.js";
import { Supervisor } from "../src/supervisor.js";
import type { Runtime, Observation } from "../src/runtime.js";
import type { Workspaces } from "../src/workspaces.js";
import type { HostAdapter } from "../src/host-adapter.js";

type Session = Observation & { role: Role; prompt: string };
export class FakeRuntime implements Runtime {
  onFinish?: (id: string, value: unknown) => void;
  sessions = new Map<string, Session>();
  dispatches: string[] = [];
  healthy = true;
  dispatchFailure: "before" | "after" | null = null;
  abortFailure = false;
  preflightFailure = false;
  async preflight() {
    if (this.preflightFailure) throw new Error("OpenCode GET /mcp timed out");
  }
  async health() {
    if (!this.healthy) throw new Error("Runtime unavailable");
    return { version: "1.18.34" };
  }
  async create(_workspace: string, _title: string, role: Role) {
    const id = randomUUID();
    this.sessions.set(id, {
      role, prompt: "", state: "idle", admitted: false, finalText: null, error: null, tokens: 0, cost: 0,
    });
    return id;
  }
  async dispatch(_workspace: string, id: string, prompt: string, _model: Model) {
    this.dispatches.push(id);
    if (this.dispatchFailure === "before") throw new Error("Dispatch connection failed");
    const session = this.session(id);
    Object.assign(session, { prompt, admitted: true, state: "busy", finalText: null });
    const token = /^HOST QUESTION CONTINUATION: ([a-f0-9-]{36})\./.exec(prompt)?.[1];
    if (token) session.continuationIds = [...(session.continuationIds ?? []), token];
    if (this.dispatchFailure === "after") throw new Error("Response connection failed");
  }
  async inspect(_workspace: string, id: string): Promise<Observation> { return { ...this.session(id) }; }
  async abort(_workspace: string, id: string) {
    if (this.abortFailure) throw new Error("Abort unavailable");
    this.session(id).state = "idle";
  }
  session(id: string) {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown session ${id}`);
    return session;
  }
  finish(id: string, value: unknown) {
    this.onFinish?.(id, value);
    Object.assign(this.session(id), { state: "idle", finalText: JSON.stringify(value) });
  }
}

export class FakeWorkspaces implements Workspaces {
  async initialize(run: Run) { return { baseCommit: null, integrationPath: run.input.repository }; }
  async prepare(run: Run, _attempt: Attempt) { return { path: run.input.repository, baselineTree: null }; }
  async capture() { return null; }
  async integrate() {}
  async finalize() { return null; }
  async candidate(_run: Run, id: string) { return { tree: null, patchPath: null, patchHash: id }; }
  async validateCandidate() {}
  async applyAccepted() {}
}

export function harness(maxAgents = 9, hostAdapter?: HostAdapter) {
  const root = mkdtempSync(join(tmpdir(), "swarm-test-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const model = { providerID: "test", modelID: "test-model" };
  const config = parseConfig({
    dataDir: join(root, "state"), allowedRoots: [repo], globalMaxAgents: maxAgents,
    idleGraceMs: 1000, models: { commander: model, worker: model, verifier: model, strong: model },
    ...(hostAdapter ? { hostBridge: { registryDir: "/unused-test-registry" } } : {}),
  }, root);
  let time = Date.now();
  let store = new Store(config.dataDir);
  const runtime = new FakeRuntime();
  const workspaces = new FakeWorkspaces();
  let supervisor = new Supervisor(store, config, runtime, workspaces, "test-secret", () => time, hostAdapter);
  runtime.onFinish = (id, value) => {
    const attempt = store.attempts().find((a) => a.sessionId === id);
    if (!attempt || attempt.outputContract !== "submission") return;
    const role = store.task(attempt.taskId).role;
    const parsed = (role === "commander" ? planSchema : resultSchema).safeParse(value);
    if (parsed.success) supervisor.submit(supervisor.capability(attempt), role === "commander" ? "plan" : "result", parsed.data);
  };
  return {
    root, repo, config, runtime, workspaces,
    get store() { return store; },
    get supervisor() { return supervisor; },
    advance(ms: number) { time += ms; },
    restart() {
      store.close();
      store = new Store(config.dataDir);
      supervisor = new Supervisor(store, config, runtime, workspaces, "test-secret", () => time, hostAdapter);
    },
    async start(extra: Record<string, unknown> = {}) {
      return supervisor.start({
        idempotencyKey: "test-run", goal: "Complete a bounded task", acceptance: ["Prove the result"],
        repository: repo, ...extra,
      });
    },
    cleanup() { store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
export function plan(count = 1): Plan {
  return { tasks: Array.from({ length: count }, (_, i) => ({
    key: `task-${i}`, title: `Task ${i}`, instructions: "Do bounded work",
    dependsOn: [], acceptance: ["Demonstrate success"], tier: "economy",
  })) };
}
export const success = {
  outcome: "success", summary: "Validated result", evidence: ["Tests passed"], facts: [],
};
export const checkpoint = {
  summary: "Partial progress", completed: ["Inspected inputs"], next: ["Finish work"], blockers: [],
};
