#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { canonicalRepository, parseConfig } from "./config.js";
import { OpenCodeRuntime } from "./runtime.js";
import type { Observation } from "./runtime.js";
import { errorMessage, modelSchema } from "./domain.js";
import { complexSources, paginationOracle, paginationSpec, researchOracle, researchSpec } from "./benchmark-fixtures.js";
import { prepareRepositoryFixture, sourceMapSchema } from "./benchmark-repository.js";

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
export const benchmarkOptions = z.object({
  fixture: z.enum(["range-boundaries", "parallel-utils", "cursor-pagination", "queue-research", "repository-map"]).default("range-boundaries"),
  sourceRepository: z.string().min(1).optional(),
  repetitions: z.number().int().min(1).max(20).default(1),
  minutes: z.number().int().min(1).max(60).default(10),
  maxTokens: z.number().int().positive().default(400000),
  maxAgents: z.number().int().min(1).max(9).default(2),
  execution: z.enum(["staged", "peers"]).optional(),
  structuredContributions: z.boolean().optional(),
  baselineModel: modelSchema.optional(),
  first: z.enum(["single", "swarm"]).default("single"),
}).strict().refine((options) => (options.fixture === "repository-map") === (options.sourceRepository !== undefined),
  "repository-map requires sourceRepository; other fixtures must omit it").refine((options) =>
    !options.structuredContributions || (options.fixture === "repository-map" && options.execution === "peers"),
  "structuredContributions requires repository-map with execution=peers");
export type BenchmarkOptions = z.infer<typeof benchmarkOptions>;

const fixtureSources = {
  ...complexSources,
  "range-boundaries": {
    "range.mjs": "export function inRange(value, min, max) {\n  return value > min && value < max;\n}\n",
  },
  "parallel-utils": {
    "range.mjs": "export function inRange(value, min, max) {\n  return value > min && value < max;\n}\n",
    "median.mjs": "export function median(values) {\n  const sorted = values.sort();\n  return sorted[Math.floor(sorted.length / 2)];\n}\n",
    "unique.mjs": "export function unique(values) {\n  return values.filter((value, index) => values.indexOf(value) !== index);\n}\n",
  },
};

export function fixtureSpec(fixture: BenchmarkOptions["fixture"]): string {
  if (fixture === "repository-map") throw new Error("Repository-map instructions must come from the pinned source corpus");
  if (fixture === "queue-research") return `${researchSpec}\nFor swarm workers and verifier, put the entire JSON answer object as a JSON string in result.summary when calling result_submit. The verifier must independently reconstruct and submit the full answer, not merely say that workers are correct. Preserve the usual result envelope and evidence fields.`;
  if (fixture === "cursor-pagination") return `${paginationSpec}\nDo not commit, push, spawn subagents, start services, or access other trial directories.`;
  return [
    "Fix the documented utility bugs. Change implementation files only; do not edit SPEC.md or public.test.mjs.",
    "range.mjs: inRange(value,min,max) includes both boundaries. Reject reversed bounds with RangeError. Inputs are finite numbers.",
    ...(fixture === "parallel-utils" ? [
      "median.mjs: median(numbers) sorts numerically, averages the middle two for even length, throws RangeError on empty input, and never mutates its input.",
      "unique.mjs: unique(values) returns first-occurrence order, uses SameValueZero equality (including NaN), and never mutates its input.",
    ] : []),
    "Run node --test public.test.mjs. External independent tests will also evaluate the implementation.",
    "Do not commit, push, spawn subagents, use swarm control tools, start services, or access other trial directories.",
  ].join("\n");
}

function oracleSource(fixture: BenchmarkOptions["fixture"]): string {
  if (fixture === "queue-research") return researchOracle;
  if (fixture === "cursor-pagination") return paginationOracle;
  return `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const root = process.argv[2];
const { inRange } = await import(pathToFileURL(join(root, "range.mjs")));
const tests = [
  () => assert.equal(inRange(0,0,10),true),
  () => assert.equal(inRange(10,0,10),true),
  () => assert.equal(inRange(5,0,10),true),
  () => assert.equal(inRange(-1,0,10),false),
  () => assert.equal(inRange(11,0,10),false),
  () => assert.equal(inRange(2,2,2),true),
  () => assert.throws(() => inRange(5,10,0),RangeError),
];
${fixture === "parallel-utils" ? `
const { median } = await import(pathToFileURL(join(root, "median.mjs")));
const { unique } = await import(pathToFileURL(join(root, "unique.mjs")));
tests.push(
  () => assert.equal(median([10,2,3]),3),
  () => assert.equal(median([9,1,3,7]),5),
  () => assert.equal(median([4]),4),
  () => assert.throws(() => median([]),RangeError),
  () => { const a=[3,1,2]; median(a); assert.deepEqual(a,[3,1,2]); },
  () => assert.deepEqual(unique([2,1,2,3,1]),[2,1,3]),
  () => assert.deepEqual(unique([NaN,NaN,0,-0]),[NaN,0]),
  () => assert.deepEqual(unique([]),[]),
  () => { const a=[1,1,2]; unique(a); assert.deepEqual(a,[1,1,2]); },
);` : ""}
const failures = [];
for (let i=0;i<tests.length;i++) {
  try { tests[i](); } catch(error) { failures.push({case:i+1,message:error.message}); }
}
console.log(JSON.stringify({passed:tests.length-failures.length,total:tests.length,failures}));
`;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["--no-pager", ...args], { cwd, timeout: 30000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
}

export async function prepareFixture(root: string, fixture: BenchmarkOptions["fixture"]) {
  if (fixture === "repository-map") throw new Error("Use prepareRepositoryFixture with an explicit source repository");
  const base = join(root, "base");
  await mkdir(base, { recursive: true, mode: 0o700 });
  for (const [file, content] of Object.entries(fixtureSources[fixture])) await writeFile(join(base, file), content, { flag: "wx" });
  await writeFile(join(base, "SPEC.md"), fixtureSpec(fixture), { flag: "wx" });
  if (fixture !== "queue-research") await writeFile(join(base, "public.test.mjs"),
    fixture === "cursor-pagination"
      ? 'import {test} from "node:test";\nimport assert from "node:assert/strict";\nimport {collect} from "./client.mjs";\ntest("all pages",()=>assert.deepEqual(collect([1,2,3,4,5,6,7,8],2),[1,2,3,4,5,6,7,8]));\n'
      : 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { inRange } from "./range.mjs";\ntest("inclusive lower boundary",()=>assert.equal(inRange(0,0,10),true));\n', { flag: "wx" });
  const oracle = join(root, "oracle.mjs");
  await writeFile(oracle, oracleSource(fixture), { flag: "wx" });
  await git(base, "init");
  await git(base, "add", ".");
  await git(base, "-c", "user.name=Swarm Benchmark", "-c", "user.email=benchmark@example.invalid", "commit", "-m",
    "Create isolated benchmark fixture\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>");
  return { base, oracle, commit: await git(base, "rev-parse", "HEAD") };
}

export async function gradeFixture(repository: string, oracle: string, baseCommit: string, fixture: BenchmarkOptions["fixture"], answerPath?: string) {
  const { stdout } = await exec(process.execPath, [oracle, repository, ...(answerPath ? [answerPath] : [])], { timeout: 15000, maxBuffer: 1024 * 1024 });
  const scores = z.object({
    passed: z.number().int().nonnegative(), total: z.number().int().positive(),
    failures: z.array(z.object({ case: z.number(), message: z.string() })),
  }).parse(JSON.parse(stdout) as unknown);
  const changes = [
    ...(await git(repository, "diff", "--name-only", baseCommit)).split("\n"),
    ...(await git(repository, "ls-files", "--others", "--exclude-standard")).split("\n"),
  ].filter(Boolean);
  const allowed = fixture === "queue-research" || fixture === "repository-map" ? [] : Object.keys(fixtureSources[fixture]);
  const forbiddenChanges = changes.filter((path) => !allowed.includes(path));
  const headUnchanged = await git(repository, "rev-parse", "HEAD") === baseCommit;
  return { ...scores, forbiddenChanges, headUnchanged,
    correct: scores.passed === scores.total && forbiddenChanges.length === 0 && headUnchanged };
}

export type ArmResult = {
  arm: "single" | "swarm"; repetition: number; repository: string;
  status: string; reason: string | null; runId?: string; sessionId?: string;
  idempotencyKey?: string; gradingPath?: string;
  answerPath?: string; finalAnswer?: string;
  lifecycle?: ReturnType<typeof summarizeLifecycle>;
  wallMs: number; validationMs: number; tokens: number; reportedCostUsd: number;
  attempts: number; retries: number; outputSubmissions: number; observedPeakAgents: number;
  toolCalls: number; toolErrors: number; submissionErrors: number;
  coordinationErrors?: number;
  contributionProgress?: unknown;
  grade: Awaited<ReturnType<typeof gradeFixture>> | null; gradeError: string | null;
  correct: boolean; details: unknown;
};

export function summarize(results: ArmResult[]) {
  return (["single", "swarm"] as const).map((arm) => {
    const trials = results.filter((r) => r.arm === arm);
    const successful = trials.filter((r) => r.correct);
    const median = (values: number[]) => {
      if (!values.length) return null;
      const sorted = [...values].sort((a, b) => a - b);
      return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
    };
    return { arm, trials: trials.length, correct: successful.length,
      successRate: trials.length ? successful.length / trials.length : null,
      medianSuccessfulWallMs: median(successful.map((r) => r.wallMs)),
      totalTokens: trials.reduce((sum, r) => sum + r.tokens, 0),
      totalReportedCostUsd: trials.reduce((sum, r) => sum + r.reportedCostUsd, 0),
      medianSuccessfulTokens: median(successful.map((r) => r.tokens)) };
  });
}

export function summarizeLifecycle(events: { type: string; at: number; data: { attemptId?: string | undefined; role?: string | undefined } }[]) {
  const active = new Set<string>();
  const starts = new Map<string, { at: number; role: string }>();
  const durations: { attemptId: string; role: string; elapsedMs: number; outcome: string }[] = [];
  let peakAgents = 0;
  for (const event of events) {
    const id = event.data.attemptId;
    if (!id) continue;
    if (event.type === "attempt.created") {
      active.add(id);
      starts.set(id, { at: event.at, role: event.data.role ?? "unknown" });
      peakAgents = Math.max(peakAgents, active.size);
    }
    if (["attempt.succeeded", "attempt.failed", "attempt.cancelled", "contribution.round_ended"].includes(event.type)) {
      active.delete(id);
      const start = starts.get(id);
      if (start) durations.push({ attemptId: id, role: start.role,
        elapsedMs: event.at - start.at, outcome: event.type });
    }
  }
  return { peakAgents, unsettledAttempts: [...active], durations };
}

const statusSchema = z.object({
  run: z.object({ id: z.string(), status: z.string(), reason: z.string().nullable(),
    integrationPath: z.string().nullable(), result: z.object({ summary: z.string() }).nullable().optional() }),
  progress: z.unknown().optional(),
  activeAgents: z.number(),
  usage: z.object({ tokens: z.number(), costUsd: z.number() }),
  agents: z.array(z.object({
    id: z.string(), taskId: z.string(), status: z.string(), startedAt: z.number(),
    tokens: z.number(), cost: z.number(), model: modelSchema, error: z.string().nullable(),
    submission: z.unknown().optional(),
    result: z.object({ summary: z.string() }).nullable().optional(),
    toolCalls: z.number().optional(), toolErrors: z.number().optional(), submissionErrors: z.number().optional(),
    coordinationErrors: z.number().optional(),
  })),
});

export async function runBenchmark(options: BenchmarkOptions, configPath: string, workspace: string): Promise<string> {
  const config = parseConfig(JSON.parse(await readFile(configPath, "utf8")) as unknown, dirname(configPath));
  canonicalRepository(workspace, config);
  process.env[config.opencode.passwordEnv] ||= (await readFile(join(config.dataDir, "opencode-password"), "utf8")).trim();
  const runtime = new OpenCodeRuntime(config.opencode);
  const research = options.fixture === "queue-research" || options.fixture === "repository-map";
  const baselineRole = research ? "commander" : "worker";
  const singleRuntime = new OpenCodeRuntime({
    ...config.opencode, agents: { ...config.opencode.agents, [baselineRole]: research ? "plan" : "build" },
  }, false);
  await runtime.health();
  config.models = await runtime.resolveModels(config.models, workspace);
  const baseline = options.baselineModel ?? config.models.strong;
  await runtime.resolveModels({ commander: baseline, worker: baseline, verifier: baseline, strong: baseline }, workspace);
  await runtime.preflight(workspace);
  const client = new Client({ name: "swarm-benchmark", version: "1" });
  const token = (await readFile(join(config.dataDir, "control-token"), "utf8")).trim();
  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await client.callTool({ name, arguments: args });
    const content = z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(result.content);
    if (result.isError) throw new Error(`Benchmark ${name}: ${content.map((p) => p.text ?? "").join("\n")}`);
    return JSON.parse(content.find((p) => p.type === "text")?.text ?? "") as unknown;
  }
  const results: ArmResult[] = [];
  const parent = join(workspace, ".swarm-bench");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, "trial-"));
  const reportPath = join(root, "report.json");
  let fixture: { commit: string; goal: string; oracleSha256: string;
    initialGrade: Awaited<ReturnType<typeof gradeFixture>>;
    sourceFiles?: number; referenceCharacters?: number } | null = null;
  let completedAt: string | null = null;
  const metadata = { version: 1, startedAt: new Date().toISOString(), options, models: config.models,
    baselineModel: baseline, openCodeVersion: config.opencode.expectedVersion,
    baselineAgent: research ? "plan" : "build",
    assignmentPromptSha256: createHash("sha256").update(await readFile(new URL("../../src/prompts.ts", import.meta.url))).digest("hex"),
    configSha256: createHash("sha256").update(await readFile(configPath)).digest("hex"),
    limitations: [`Single baseline uses OpenCode's ${research ? "plan" : "build"} agent via HTTP with swarm tools denied, without TUI/client startup time or nested agents.`,
      options.execution === "peers"
        ? "Swarm includes equal peers, candidate freezing and independent verification; mixed models are a system comparison, not a pure parallelism test."
        : "Swarm includes commander/verifier overhead; mixed models are a system comparison, not a pure parallelism test.",
      "Usage and cost are provider-reported, lagging, and not subscription invoice charges.",
      "Existing shared server is warm; caches, rate limits and system load are uncontrolled.",
      "Observed concurrency is a one-second sampled lower bound, not a proof of absent short overlaps.",
      "No model-independent latency or speedup claims from one pair; failures are retained.",
      "External tests run outside the checkout, but are not an adversarial sandbox."] };
  const save = async () => {
    const temporary = `${reportPath}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ ...metadata, fixture, completedAt, results, summary: summarize(results) }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, reportPath);
  };
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${config.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    const repositoryFixture = options.fixture === "repository-map"
      ? await prepareRepositoryFixture(root, resolve(options.sourceRepository!)) : null;
    const prepared = repositoryFixture ?? await prepareFixture(root, options.fixture);
    const goal = repositoryFixture?.goal ?? fixtureSpec(options.fixture);
    const initial = await gradeFixture(prepared.base, prepared.oracle, prepared.commit, options.fixture);
    if (initial.correct) throw new Error("Benchmark fixture unexpectedly passes before repair");
    fixture = { commit: prepared.commit, goal, initialGrade: initial,
      oracleSha256: createHash("sha256").update(await readFile(prepared.oracle)).digest("hex"),
      ...(repositoryFixture ? { sourceFiles: repositoryFixture.sourceFiles, referenceCharacters: repositoryFixture.referenceCharacters } : {}) };
    await save();
    console.log(JSON.stringify({ event: "benchmark.started", reportPath, baseline, options }));
    for (let repetition = 0; repetition < options.repetitions; repetition++) {
      const first = repetition % 2 === 0 ? options.first : options.first === "single" ? "swarm" : "single";
      for (const arm of [first, first === "single" ? "swarm" : "single"] as const) {
        const repository = join(root, `${repetition + 1}-${arm}`);
        await git(root, "clone", "--no-hardlinks", prepared.base, repository);
        canonicalRepository(repository, config);
        const started = performance.now();
        const deadline = Date.now() + options.minutes * 60000;
        const row: ArmResult = { arm, repetition: repetition + 1, repository, status: "preparing", reason: null,
          wallMs: 0, validationMs: 0, tokens: 0, reportedCostUsd: 0, attempts: 0, retries: 0,
          outputSubmissions: 0, observedPeakAgents: 0, toolCalls: 0, toolErrors: 0, submissionErrors: 0,
          grade: null, gradeError: null, correct: false, details: null };
        results.push(row); await save();
        let gradingPath = repository;
        try {
          if (arm === "single") {
            await runtime.preflight(repository);
            row.sessionId = await singleRuntime.create(repository, "Benchmark standalone task", baselineRole, !research);
            row.attempts = 1; row.observedPeakAgents = 1;
            row.status = "running"; await save();
            await singleRuntime.dispatch(repository, row.sessionId,
              `${goal}\nWork independently without MCP tools or subagents. ${research ? "Return the required JSON answer as your final text; do not use result_submit." : "Fix the code, run the tests, then return a short summary."} You have ${options.minutes} minutes.`, baseline, baselineRole);
            let observation: Observation;
            while (true) {
              observation = await runtime.inspect(repository, row.sessionId);
              row.tokens = observation.tokens; row.reportedCostUsd = observation.cost;
              row.toolCalls = observation.toolCalls ?? 0; row.toolErrors = observation.toolErrors ?? 0;
              row.submissionErrors = observation.submissionErrors ?? 0;
              row.wallMs = Math.round(performance.now() - started);
              await save();
              if (row.tokens >= options.maxTokens) { row.status = "budget"; row.reason = "Reported token budget reached"; break; }
              if (Date.now() >= deadline) { row.status = "timeout"; row.reason = "Wall deadline reached"; break; }
              if (observation.state === "blocked" || observation.error) {
                row.status = "blocked"; row.reason = observation.error ?? "Permission/question wait"; break;
              }
              if (observation.state === "idle" && observation.finalText !== null) {
                row.finalAnswer = observation.finalText; row.status = "completed"; break;
              }
              await sleep(1000);
            }
          } else {
            row.idempotencyKey = `benchmark-${root.split("/").at(-1)}-${repetition}`;
            await save();
            const run = z.object({ id: z.string() }).parse(await call("run_start", {
              idempotencyKey: row.idempotencyKey, repository,
              goal, acceptance: options.fixture === "repository-map"
                ? ["Map every listed source file with exact local dependencies and first declaration name/line", "Delivered result contains the COMPLETE compact JSON files object, at most 16000 characters; independently verify every record", "No file edits or shell execution"]
                : research ? ["Answer all ten questions accurately with supporting file-line citations", "Verifier summary contains the complete JSON answers object", "No file edits or shell execution"]
                : ["Fix documented behavior", "Run public tests", "Do not edit tests or specifications"],
              mode: research ? "research" : "code", minutes: options.minutes, maxTokens: options.maxTokens, maxAgents: options.maxAgents,
              ...(options.execution ? { execution: options.execution } : {}),
              ...(options.structuredContributions && repositoryFixture ? {
                collaboration: { structured: { keys: repositoryFixture.keys, keyField: "path", collection: "files",
                  recordSchema: z.toJSONSchema(sourceMapSchema.shape.files.element, { target: "draft-7" }) } },
              } : {}),
            }));
            row.runId = run.id; row.status = "running"; await save();
            while (true) {
              const status = statusSchema.parse(await call("run_status", { runId: run.id }));
              row.tokens = status.usage.tokens; row.reportedCostUsd = status.usage.costUsd;
              row.attempts = status.agents.length;
              row.retries = status.agents.length - new Set(status.agents.map((a) => a.taskId)).size;
              row.outputSubmissions = status.agents.filter((a) => a.submission !== undefined).length;
              row.observedPeakAgents = Math.max(row.observedPeakAgents, status.activeAgents);
              row.details = status.agents;
              row.toolCalls = status.agents.reduce((sum, a) => sum + (a.toolCalls ?? 0), 0);
              row.toolErrors = status.agents.reduce((sum, a) => sum + (a.toolErrors ?? 0), 0);
              row.submissionErrors = status.agents.reduce((sum, a) => sum + (a.submissionErrors ?? 0), 0);
              row.coordinationErrors = status.agents.reduce((sum, a) => sum + (a.coordinationErrors ?? 0), 0);
              row.contributionProgress = status.progress;
              if (status.run.integrationPath) gradingPath = status.run.integrationPath;
              row.wallMs = Math.round(performance.now() - started);
              await save();
              if (!["queued", "running"].includes(status.run.status)) {
                row.status = status.run.status; row.reason = status.run.reason; break;
              }
              if (Date.now() >= deadline) { row.status = "timeout"; row.reason = "Wall deadline reached"; break; }
              await sleep(1000);
            }
          }
        } catch (error) {
          row.status = "error"; row.reason = errorMessage(error);
        } finally {
          row.wallMs = Math.round(performance.now() - started);
          try {
            // Stop and observe idle before grading or starting the next arm.
            if (row.sessionId) {
              await runtime.abort(repository, row.sessionId);
              let idle = false;
              for (let i = 0; i < 30; i++) {
                const observation = await runtime.inspect(repository, row.sessionId);
                row.tokens = Math.max(row.tokens, observation.tokens);
                row.reportedCostUsd = Math.max(row.reportedCostUsd, observation.cost);
                row.toolCalls = Math.max(row.toolCalls, observation.toolCalls ?? 0);
                row.toolErrors = Math.max(row.toolErrors, observation.toolErrors ?? 0);
                row.submissionErrors = Math.max(row.submissionErrors, observation.submissionErrors ?? 0);
                if (observation.state === "idle") { idle = true; break; }
                await sleep(1000);
              }
              if (!idle) throw new Error(`Standalone session ${row.sessionId} did not stop; inspect it before more trials`);
            }
            if (row.runId) {
              let status = statusSchema.parse(await call("run_status", { runId: row.runId }));
              if (!["succeeded", "failed", "cancelled"].includes(status.run.status)) await call("run_control", { runId: row.runId, action: "cancel" });
              for (let i = 0; i < 30 && status.activeAgents; i++) {
                await sleep(1000);
                status = statusSchema.parse(await call("run_status", { runId: row.runId }));
              }
              row.tokens = status.usage.tokens; row.reportedCostUsd = status.usage.costUsd;
              row.details = status.agents;
              row.attempts = status.agents.length;
              row.retries = status.agents.length - new Set(status.agents.map((a) => a.taskId)).size;
              row.outputSubmissions = status.agents.filter((a) => a.submission !== undefined).length;
              row.toolCalls = status.agents.reduce((sum, a) => sum + (a.toolCalls ?? 0), 0);
              row.toolErrors = status.agents.reduce((sum, a) => sum + (a.toolErrors ?? 0), 0);
              row.submissionErrors = status.agents.reduce((sum, a) => sum + (a.submissionErrors ?? 0), 0);
              row.coordinationErrors = status.agents.reduce((sum, a) => sum + (a.coordinationErrors ?? 0), 0);
              row.contributionProgress = status.progress;
              if (status.run.integrationPath) gradingPath = status.run.integrationPath;
              if (status.activeAgents) throw new Error(`Run ${row.runId} still active; inspect it before more trials`);
              const verified = z.object({
                tasks: z.array(z.object({ role: z.string(), result: z.object({ summary: z.string() }).nullable() })),
              }).parse(await call("run_status", { runId: row.runId }));
              const verifier = verified.tasks.findLast((task) => task.role === "verifier" && task.result);
              if (status.run.result) row.finalAnswer = status.run.result.summary;
              else if (verifier?.result && !options.structuredContributions) row.finalAnswer = verifier.result.summary;
              const events: Parameters<typeof summarizeLifecycle>[0] = [];
              let after = 0;
              while (true) {
                const page = z.object({ events: z.array(z.object({ seq: z.number(), type: z.string(), at: z.number(),
                  data: z.object({ attemptId: z.string().optional(), role: z.string().optional() }) })), cursor: z.number() })
                  .parse(await call("run_events", { runId: row.runId, after, limit: 200 }));
                events.push(...page.events);
                if (!page.events.length) break;
                after = page.cursor;
              }
              row.lifecycle = summarizeLifecycle(events);
            }
          } catch (error) {
            row.status = "cleanup_error"; row.reason = errorMessage(error);
            row.wallMs = Math.round(performance.now() - started);
            await save();
            throw error;
          }
        }
        if (row.idempotencyKey && !row.runId) {
          await save();
          throw new Error(`Run admission unknown for ${row.idempotencyKey}; inspect run_list before more trials`);
        }
        row.wallMs = Math.round(performance.now() - started);
        row.gradingPath = gradingPath;
        if (research) {
          row.answerPath = join(root, `${repetition + 1}-${arm}-answer.json`);
          await writeFile(row.answerPath, row.finalAnswer ?? "", { mode: 0o600 });
        }
        const validationStarted = performance.now();
        try { row.grade = await gradeFixture(gradingPath, prepared.oracle, prepared.commit, options.fixture, row.answerPath); }
        catch (error) { row.gradeError = errorMessage(error); }
        row.validationMs = Math.round(performance.now() - validationStarted);
        row.correct = ["completed", "succeeded"].includes(row.status) && row.grade?.correct === true;
        await save();
        console.log(JSON.stringify({ event: "benchmark.arm_completed", arm, correct: row.correct,
          status: row.status, wallMs: row.wallMs, tokens: row.tokens, cost: row.reportedCostUsd }));
      }
    }
    completedAt = new Date().toISOString();
    return reportPath;
  } finally {
    try { await save(); } finally { await client.close(); }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--execute") throw new Error("Usage: npm run benchmark -- --execute /path/to/benchmark.json (makes live model calls)");
  const options = benchmarkOptions.parse(JSON.parse(await readFile(resolve(args[1]!), "utf8")) as unknown);
  console.log(await runBenchmark(options, resolve(process.env.SWARM_CONFIG ?? "swarm.config.json"), process.cwd()));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => { console.error(errorMessage(error)); process.exitCode = 1; });
}
