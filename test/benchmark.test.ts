import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, readdir, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { benchmarkOptions, prepareFixture, gradeFixture, runBenchmark, summarize } from "../src/benchmark.js";
import type { ArmResult } from "../src/benchmark.js";
import { harness, plan, success } from "./helpers.js";
import { researchReference } from "../src/benchmark-fixtures.js";
import { repositorySourceMap, sourceMapSchema } from "../src/benchmark-repository.js";
import { listenMcp } from "../src/mcp.js";
import { z } from "zod";

const fixedRange = "export function inRange(value,min,max) { if(min>max) throw new RangeError(); return value>=min && value<=max; }\n";

test("benchmark independent grading fails known bugs, checks boundaries, and detects test tampering", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const prepared = await prepareFixture(h.repo, "parallel-utils");
  assert.equal((await gradeFixture(prepared.base, prepared.oracle, prepared.commit, "parallel-utils")).correct, false);
  await writeFile(join(prepared.base, "range.mjs"), fixedRange);
  await writeFile(join(prepared.base, "median.mjs"), "export function median(a) { if(!a.length) throw new RangeError(); const b=[...a].sort((a,b)=>a-b); const n=b.length; return n%2 ? b[(n-1)/2] : (b[n/2-1]+b[n/2])/2; }\n");
  await writeFile(join(prepared.base, "unique.mjs"), "export function unique(a) { return [...new Set(a)]; }\n");
  const score = await gradeFixture(prepared.base, prepared.oracle, prepared.commit, "parallel-utils");
  assert.equal(score.total, 16);
  assert.equal(score.correct, true);
  await writeFile(join(prepared.base, "unrelated.txt"), "not an implementation file\n");
  const extraFile = await gradeFixture(prepared.base, prepared.oracle, prepared.commit, "parallel-utils");
  assert.equal(extraFile.correct, false);
  assert.deepEqual(extraFile.forbiddenChanges, ["unrelated.txt"]);
  await writeFile(join(prepared.base, "public.test.mjs"), "// tampered\n");
  const tampered = await gradeFixture(prepared.base, prepared.oracle, prepared.commit, "parallel-utils");
  assert.equal(tampered.passed, 16);
  assert.equal(tampered.correct, false);
  assert.deepEqual(tampered.forbiddenChanges, ["public.test.mjs", "unrelated.txt"]);
});

for (const scenario of ["code", "abort-failure", "research", "peers", "peer-rejection", "repository-map", "structured-map"] as const) {
test(`benchmark orchestration: ${scenario}`, async (t) => {
  const failAbort = scenario === "abort-failure";
  const repositoryMap = scenario === "repository-map" || scenario === "structured-map";
  const research = scenario === "research" || scenario === "peer-rejection" || repositoryMap;
  const peers = scenario === "peers" || scenario === "peer-rejection" || repositoryMap;
  const h = harness();
  const sourceRepository = join(h.root, "external-public-source");
  let answer: unknown = researchReference;
  if (repositoryMap) {
    await mkdir(sourceRepository);
    await writeFile(join(sourceRepository, "example.py"), "def inspect():\n    return 1\n");
    const exec = promisify(execFile);
    const git = (...args: string[]) => exec("git", ["--no-pager", ...args], { cwd: sourceRepository });
    await git("init");
    await git("add", ".");
    await git("-c", "user.name=Swarm Test", "-c", "user.email=swarm@example.invalid", "commit", "-m", "Fixture");
    answer = await repositorySourceMap(sourceRepository, ["example.py"]);
  }
  const options = benchmarkOptions.parse({
    ...(repositoryMap ? { fixture: "repository-map", sourceRepository }
      : research ? { fixture: "queue-research" } : {}),
    ...(peers ? { execution: "peers" } : {}),
    ...(scenario === "structured-map" ? { structuredContributions: true } : {}),
  });
  const http = await listenMcp(h.supervisor, "benchmark-token", 0);
  let stopping = false;
  const loop = async () => {
    while (!stopping) {
      await h.supervisor.tick();
      await new Promise((done) => setTimeout(done, 10));
    }
  };
  let baselineRepository = "";
  const runtime = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/global/health") { res.end('{"healthy":true,"version":"1.18.34"}'); return; }
    if (url.pathname === "/provider") { res.end(JSON.stringify({
      all: [{ id: "test", models: { "test-model": {} } }], connected: ["test"], default: { test: "test-model" },
    })); return; }
    if (url.pathname === "/mcp") { res.end('{"swarm_memory":{"status":"connected"}}'); return; }
    if (url.pathname === "/agent") { res.end('[{"name":"build"},{"name":"plan"}]'); return; }
    if (url.pathname === "/session" && req.method === "POST") {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { agent: string; permission: {permission: string; action: string}[] };
      assert.equal(body.agent, research ? "plan" : "build");
      assert.equal(body.permission.some((p) => p.permission === "edit" && p.action === "allow"), !research);
      assert.equal(body.permission.some((p) => p.permission === "swarm_memory_*" && p.action === "deny"), true);
      assert.equal(body.permission.some((p) => p.permission.startsWith("swarm_memory_") && p.action === "allow"), false);
      baselineRepository = url.searchParams.get("directory")!;
      res.end('{"id":"ses_baseline"}'); return;
    }
    if (url.pathname.endsWith("/prompt_async")) {
      if (!research) await writeFile(join(baselineRepository, "range.mjs"), fixedRange);
      res.statusCode = 204; res.end(); return;
    }
    if (url.pathname.endsWith("/abort")) {
      if (failAbort) res.statusCode = 500;
      res.end("true"); return;
    }
    if (url.pathname === "/session/status") { res.end("{}"); return; }
    if (url.pathname === "/permission" || url.pathname === "/question") { res.end("[]"); return; }
    res.end(JSON.stringify([
      { info: { id: "u", role: "user", time: { created: 1 } }, parts: [] },
      { info: { id: "a", role: "assistant", time: { created: 2, completed: 3 }, finish: "stop",
        tokens: { input: 20, output: 10 }, cost: 0.01 }, parts: [{ type: "text", text: research ? JSON.stringify(answer) : "Done" }] },
    ]));
  });
  await new Promise<void>((done) => runtime.listen(0, "127.0.0.1", done));
  const originalDispatch = h.runtime.dispatch.bind(h.runtime);
  let rejected = false;
  h.runtime.dispatch = async (workspace, id, prompt, model) => {
    await originalDispatch(workspace, id, prompt, model);
    if (scenario === "structured-map" && h.runtime.session(id).role === "worker") {
      const attempt = h.store.attempts().find((a) => a.sessionId === id)!;
      const capability = h.supervisor.capability(attempt);
      const claim = h.supervisor.claimWork(capability, { capability });
      if (claim.claimed) {
        const record = sourceMapSchema.parse(answer).files.find((f) => f.path === claim.key)!;
        h.supervisor.contribute(capability, { capability, key: claim.key, summary: "Inspected fixture",
          evidence: ["example.py:1"], recordJson: JSON.stringify(record) });
      }
      Object.assign(h.runtime.session(id), { state: "idle", finalText: "Partial progress published" });
      return;
    }
    if (scenario === "peer-rejection" && !rejected && h.runtime.session(id).role === "verifier") {
      rejected = true;
      h.runtime.finish(id, { ...success, outcome: "failure", summary: "First candidate rejected; this is not the final answer" });
      return;
    }
    // Swarm deliberately claims success without repairing the code.
    h.runtime.finish(id, h.runtime.session(id).role === "commander" ? plan()
      : scenario === "structured-map" ? success
        : research ? { ...success, summary: JSON.stringify(answer) } : success);
  };
  const ticking = loop();
  t.after(async () => {
    stopping = true; await ticking;
    await http.close();
    await new Promise<void>((done) => runtime.close(() => done()));
    h.cleanup();
  });
  const configPath = join(h.root, "config.json");
  await writeFile(configPath, JSON.stringify({
    ...h.config, port: http.port,
    opencode: { ...h.config.opencode, url: `http://127.0.0.1:${(runtime.address() as AddressInfo).port}`,
      passwordEnv: "BENCHMARK_TEST_PASSWORD" },
  }));
  await writeFile(join(h.config.dataDir, "control-token"), "benchmark-token");
  await writeFile(join(h.config.dataDir, "opencode-password"), "test-password");
  t.after(() => { delete process.env.BENCHMARK_TEST_PASSWORD; });
  let path: string;
  if (failAbort) {
    await assert.rejects(runBenchmark(options, configPath, h.repo), /HTTP 500/);
    const [trial] = await readdir(join(h.repo, ".swarm-bench"));
    path = join(h.repo, ".swarm-bench", trial!, "report.json");
  } else {
    path = await runBenchmark(options, configPath, h.repo);
  }
  const report = z.object({
    results: z.array(z.object({ arm: z.string(), correct: z.boolean(), tokens: z.number(), status: z.string() })),
    summary: z.array(z.object({ arm: z.string(), successRate: z.number().nullable(), totalTokens: z.number() })),
  }).parse(JSON.parse(await readFile(path, "utf8")) as unknown);
  if (failAbort) {
    assert.equal(report.results.length, 1);
    assert.equal(report.results[0]!.status, "cleanup_error");
    assert.equal(report.results[0]!.correct, false);
    assert.equal(report.results[0]!.tokens, 30);
    assert.equal(h.store.runs().length, 0);
    return;
  }
  assert.deepEqual(report.results.map((r) => r.arm), ["single", "swarm"]);
  assert.equal(report.results[0]!.correct, true);
  assert.equal(report.results[0]!.tokens, 30);
  assert.equal(report.results[1]!.status, "succeeded");
  assert.equal(report.results[1]!.correct, research);
  assert.equal(report.summary[1]!.successRate, research ? 1 : 0);
  assert.equal(h.store.runs()[0]!.input.execution, peers ? "peers" : undefined);
  if (scenario === "structured-map") assert.equal(h.store.contributions(h.store.runs()[0]!.id).length, 1);
  if (scenario === "peer-rejection") {
    assert.equal(rejected, true);
    assert.equal(h.store.tasks(h.store.runs()[0]!.id).filter((task) => task.role === "verifier").length, 2);
  }
});
}

test("benchmark options are bounded and summaries do not report failed trials as speed wins", () => {
  assert.equal(benchmarkOptions.parse({}).maxTokens, 400000);
  assert.throws(() => benchmarkOptions.parse({ repetitions: 0 }));
  assert.throws(() => benchmarkOptions.parse({ maxAgents: 10 }));
  assert.throws(() => benchmarkOptions.parse({ minutes: 0 }));
  assert.throws(() => benchmarkOptions.parse({ structuredContributions: true }));
  assert.equal(summarize([])[0]!.medianSuccessfulWallMs, null);
  const row: ArmResult = {
    arm: "single", repetition: 1, repository: "", status: "completed", reason: null,
    wallMs: 100, validationMs: 1, tokens: 10, reportedCostUsd: 0.1,
    attempts: 1, retries: 0, outputSubmissions: 0, observedPeakAgents: 1,
    toolCalls: 1, toolErrors: 0, submissionErrors: 0,
    grade: null, gradeError: null, correct: true, details: null,
  };
  const even = summarize([row, { ...row, wallMs: 200 }, { ...row, correct: false, wallMs: 1, tokens: 40 }])[0]!;
  assert.equal(even.medianSuccessfulWallMs, 150);
  assert.equal(even.totalTokens, 60);
  assert.equal(even.successRate, 2 / 3);
  assert.equal(summarize([row, { ...row, wallMs: 200 }, { ...row, wallMs: 900 }])[0]!.medianSuccessfulWallMs, 200);
  const failed = summarize([{ ...row, correct: false }])[0]!;
  assert.equal(failed.medianSuccessfulTokens, null);
  assert.equal(failed.totalTokens, 10);
});
