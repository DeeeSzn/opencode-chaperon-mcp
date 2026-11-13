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
import { OpenCodeRuntime } from "../src/runtime.js";
import { z } from "zod";
import { listenMcp } from "../src/mcp.js";
import { harness, plan, success } from "./helpers.js";
import { workerMcpOverrides } from "../src/cli.js";
import { Supervisor } from "../src/supervisor.js";
import type { HostAdapter } from "../src/host-adapter.js";
import { randomUUID } from "node:crypto";
import { GitWorkspaces } from "../src/workspaces.js";

test("installed OpenCode completes MCP-validated pipeline and in-session correction using local inference", {
  skip: process.env.SWARM_LIVE_OPENCODE !== "1", timeout: 60000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "swarm-live-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const callbacks: string[] = [];
  const hostAdapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, message, beforeSend) { beforeSend(); callbacks.push(message); return "delivered"; },
  };
  const h = harness(9, hostAdapter);
  let structuredCalls = 0;
  let invalidSubmissionSent = false;
  let invalidPeerCallSent = false;
  const submitted = new Set<string>();
  const peerSteps = new Map<string, number>();
  const hostNotified = new Set<string>();
  const hostSteps = new Map<string, number>();
  const dialogueSteps = new Map<string, number>();
  const firstSource = "export function total(items) { return 0; }\n";
  const candidateSource = "export function total(items) { return items.reduce((sum, item) => sum + item, 0); }\n";
  const repairedSource = "export function total(items) { if (items.some(item => item < 0)) throw new RangeError('negative'); return items.reduce((sum, item) => sum + item, 0); }\n";
  let standaloneTools: string[] | undefined;
  const inference = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = z.object({
      tools: z.array(z.object({ function: z.object({ name: z.string(), parameters: z.record(z.string(), z.unknown()) }) })).optional(),
      messages: z.array(z.unknown()),
    }).parse(JSON.parse(Buffer.concat(chunks).toString()) as unknown);
    const messages = JSON.stringify(request.messages);
    if (messages.includes("standalone denied-tools probe")) standaloneTools = request.tools?.map((t) => t.function.name) ?? [];
    const capability = /[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}/.exec(messages)?.[0];
    const commander = messages.includes("You are the swarm commander.");
    const peer = messages.includes("PEER MODE:");
    const contributor = messages.includes("CONTRIBUTION PEERS:");
    const notifyHost = messages.includes("A host callback is registered.") &&
      messages.includes("You are the swarm worker.") && capability && !hostNotified.has(capability);
    const hostManaged = messages.includes("HOST-MANAGED ASSIGNMENT:");
    const dialogue = messages.includes("Exercise midtask dialogue fixture");
    const continued = messages.includes("HOST QUESTION CONTINUATION:");
    const dialogueStep = capability ? dialogueSteps.get(capability) ?? 0 : 0;
    const dialogueTools = ["swarm_memory_host_updates", "swarm_memory_host_ack", "read", "edit",
      "swarm_memory_host_question", "swarm_memory_host_updates", "swarm_memory_host_ack",
      "edit", "bash", "swarm_memory_result_submit"];
    const hostStep = capability ? hostSteps.get(capability) ?? 0 : 0;
    const step = capability ? peerSteps.get(capability) ?? 0 : 0;
    const peerTools = ["peer_updates", "investigation", "investigation", "peer_message", "investigation", "result_submit"];
    const tool = capability && !submitted.has(capability) ? request.tools?.find((t) =>
      t.function.name === (dialogue ? (dialogueStep === 5 && !continued ? undefined : dialogueTools[dialogueStep])
        : hostManaged ? ["swarm_memory_host_updates", "swarm_memory_host_ack", "read", "edit", "bash", "swarm_memory_result_submit"][hostStep]
        : notifyHost ? "swarm_memory_host_notify"
        : contributor ? `swarm_memory_${["work_claim", "contribution_publish"][step]}`
        : peer ? `swarm_memory_${peerTools[step]}`
        : commander ? "swarm_memory_plan_submit" : "swarm_memory_result_submit")) : undefined;
    let args: unknown;
    if (tool && capability) {
      if (dialogue) {
        const partial = repairedSource.trim() + "\nexport const beforeQuestion = true;";
        args = [
          { capability }, { capability, revision: 0 }, { filePath: "source.mjs" },
          { filePath: "source.mjs", oldString: repairedSource.trim(), newString: partial },
          { capability, key: "edge-policy", text: "Should the retained fixture expose clarified=true?", waitSeconds: 30,
            checkpoint: { summary: "Partial edit saved before question", completed: ["Read source", "Added beforeQuestion"],
              next: ["Use host policy", "Run tests"], blockers: ["Need clarified policy"] } },
          { capability }, { capability, revision: 1 },
          { filePath: "source.mjs", oldString: partial, newString: partial + "\nexport const clarified = true;" },
          { command: "node --test source.test.mjs" }, { capability, result: success },
        ][dialogueStep];
        if (dialogueStep === 9) {
          assert.ok(messages.includes("pass 1"), "Continued worker must pass actual tests");
          assert.ok(messages.includes("Yes, expose clarified=true"), "Continued worker must see host answer");
          submitted.add(capability);
        }
        dialogueSteps.set(capability, dialogueStep + 1);
      } else if (hostManaged) {
        const repair = messages.includes("Host rejected candidate");
        if (hostStep === 5) assert.ok(messages.includes("pass 1"), "Worker must run and pass the actual fixture test");
        args = [
          { capability }, { capability, revision: 0 }, { filePath: "source.mjs" },
          { filePath: "source.mjs", oldString: repair ? candidateSource.trim() : firstSource.trim(),
            newString: repair ? repairedSource.trim() : candidateSource.trim() },
          { command: "node --test source.test.mjs" }, { capability, result: success },
        ][hostStep];
        hostSteps.set(capability, hostStep + 1);
        if (hostStep === 5) submitted.add(capability);
      } else if (notifyHost) {
        args = { capability, key: "local-evidence-ready" };
        hostNotified.add(capability);
      } else if (contributor) {
        args = step === 0 ? { capability } : { capability, key: "fixture", summary: "Source checked",
          evidence: ["fixture:1"], recordJson: '{"key":"fixture","value":1}' };
        peerSteps.set(capability, step + 1);
      } else if (peer && step < 5) {
        const key = `hypothesis-${capability.slice(0, 8)}`;
        if (step === 1 && !invalidPeerCallSent) {
          invalidPeerCallSent = true;
          args = { capability, command: JSON.stringify({ action: "propose", key, title: "Malformed", summary: "Captured failure shape" }) };
        } else {
          args = step === 0 ? { capability, after: 0 }
            : step === 3 ? { capability, key: "discovery", text: "Reproduction confirmed by local fixture" }
            : { capability, ...(step === 1
              ? { action: "propose", key, title: "Local reproduction", summary: "Check fixture" }
              : step === 2 ? { action: "claim", key }
              : { action: "conclude", key, summary: "Fixture validated", evidence: ["Local inference test"] }) };
          peerSteps.set(capability, step + 1);
        }
      } else if (commander && !invalidSubmissionSent) {
        invalidSubmissionSent = true;
        args = { capability, plan: { tasks: [{ key: "missing-fields" }] } };
      } else {
        args = commander ? { capability, plan: plan() } : { capability, result: success };
        submitted.add(capability);
      }
    }
    if (tool) structuredCalls++;
    res.setHeader("Content-Type", "text/event-stream");
    res.end(`data: ${JSON.stringify({
      id: "local-test", object: "chat.completion.chunk", created: 1, model: "example",
      choices: [{ index: 0, delta: tool ? {
        role: "assistant", tool_calls: [{ index: 0, id: "call_local", type: "function",
          function: { name: tool.function.name, arguments: JSON.stringify(args) } }],
      } : { role: "assistant", content: "Local test summary" }, finish_reason: null }],
    })}\n\ndata: ${JSON.stringify({
      id: "local-test", object: "chat.completion.chunk", created: 1, model: "example",
      choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((done) => inference.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => { inference.closeAllConnections(); inference.close(() => done()); }));
  const memory = await listenMcp(h.supervisor, "test-control", 0);
  const config = z.object({
    mcp: z.object({ swarm_memory: z.object({ url: z.string() }).passthrough() }),
  }).passthrough().parse(JSON.parse(await readFile(resolve("examples/opencode-workers.json"), "utf8")) as unknown);
  config.mcp.swarm_memory.url = `http://127.0.0.1:${memory.port}/worker-mcp`;
  await mkdir(join(root, "config", "opencode"), { recursive: true });
  await writeFile(join(root, "config", "opencode", "opencode.json"), JSON.stringify({
    mcp: { unrelated: { type: "remote", url: "http://127.0.0.1:1/mcp", enabled: true } },
    provider: { diagnostic: { name: "Preserved provider", npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${(inference.address() as AddressInfo).port}/v1`,
        apiKey: "local-test-only", diagnosticPadding: "x".repeat(100000) },
      models: { example: { name: "Example", tool_call: true, limit: { context: 200000, output: 1000 } } } } },
    model: "diagnostic/example", small_model: "diagnostic/example", enabled_providers: ["diagnostic"],
  }));
  await writeFile(join(workspace, "opencode.json"), JSON.stringify({
    mcp: { project_unrelated: { type: "remote", url: "http://127.0.0.1:1/mcp" } },
  }));
  const inheritedEnv = { ...process.env };
  delete inheritedEnv.NODE_TEST_CONTEXT;
  const env = {
    ...inheritedEnv,
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
    OPENCODE_CONFIG: "", OPENCODE_CONFIG_DIR: "",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_SERVER_PASSWORD: "swarm-live-test-password",
  };
  const overrides = await workerMcpOverrides(root, env);
  assert.deepEqual(overrides.unrelated, { enabled: false });
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, mcp: { ...config.mcp, ...overrides } });
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let timer: NodeJS.Timeout;
  const ready = new Promise<string>((resolveReady, reject) => {
    timer = setTimeout(() => reject(new Error(`OpenCode readiness timeout: ${output.slice(-2000)}`)), 45000);
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`OpenCode exited ${code}: ${output.slice(-2000)}`)));
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match?.[1]) { clearTimeout(timer); resolveReady(match[1]); }
    });
  });
  t.after(async () => {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await memory.close();
    h.cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const url = await ready;
  process.env.SWARM_LIVE_PASSWORD = "swarm-live-test-password";
  t.after(() => { delete process.env.SWARM_LIVE_PASSWORD; });
  const runtimeConfig = {
    url, expectedVersion: "1.18.34", timeoutMs: 20000,
    username: "opencode", passwordEnv: "SWARM_LIVE_PASSWORD",
    agents: { commander: "swarm-planner", worker: "swarm-worker", verifier: "swarm-verifier" },
  };
  const runtime = new OpenCodeRuntime(runtimeConfig);
  assert.equal((await runtime.health()).version, "1.18.34");
  const id = await runtime.create(workspace, "Swarm adapter smoke test", "commander", false);
  const mcpResponse = await fetch(`${url}/mcp?directory=${encodeURIComponent(workspace)}`, {
    headers: { authorization: `Basic ${Buffer.from("opencode:swarm-live-test-password").toString("base64")}` },
  });
  assert.equal(mcpResponse.status, 200);
  const mcpStatus = z.record(z.string(), z.object({ status: z.string() })).parse(await mcpResponse.json());
  assert.equal(mcpStatus.swarm_memory?.status, "connected");
  assert.equal(mcpStatus.unrelated?.status, "disabled");
  assert.equal(mcpStatus.project_unrelated, undefined);
  const configResponse = await fetch(`${url}/config?directory=${encodeURIComponent(workspace)}`, {
    headers: { authorization: `Basic ${Buffer.from("opencode:swarm-live-test-password").toString("base64")}` },
  });
  assert.equal(configResponse.status, 200);
  const resolved = z.object({ provider: z.record(z.string(), z.unknown()) }).parse(await configResponse.json());
  assert.ok(resolved.provider.diagnostic);
  await runtime.preflight(workspace);
  const state = await runtime.inspect(workspace, id);
  assert.equal(state.state, "idle");
  assert.equal(state.admitted, false);
  await runtime.abort(workspace, id);
  const model = { providerID: "diagnostic", modelID: "example" };
  h.config.models = { commander: model, worker: model, verifier: model, strong: model };
  const supervisor = new Supervisor(h.store, h.config, runtime, h.workspaces, "test-secret", Date.now, hostAdapter);
  const run = await supervisor.start({
    idempotencyKey: "real-opencode-structured", repository: h.repo,
    goal: "Complete local structured contract test", acceptance: ["Return fixture evidence"], maxAgents: 2,
  });
  for (let i = 0; i < 80 && ["queued", "running"].includes(h.store.run(run.id).status); i++) {
    try { await supervisor.tick(); } catch (error) {
      const attempt = h.store.attempts(run.id).at(-1)!;
      const response = await fetch(`${url}/session/${attempt.sessionId}/message?directory=${encodeURIComponent(h.repo)}`, {
        headers: { authorization: `Basic ${Buffer.from("opencode:swarm-live-test-password").toString("base64")}` },
      });
      throw new Error(`${error instanceof Error ? error.message : String(error)}; fixture response: ${await response.text()}; runtime: ${output.slice(-3000)}`);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(h.store.run(run.id).status, "succeeded", JSON.stringify(supervisor.status(run.id)));
  assert.equal(structuredCalls, 4);
  assert.equal(submitted.size, 3);
  assert.equal(h.store.attempts(run.id).length, 3);
  assert.equal(h.store.attempts(run.id).reduce((sum, a) => sum + (a.submissionErrors ?? 0), 0), 1);
  assert.equal(h.store.facts(run.id).at(-1)?.kind, "verified");
  const peerRun = await supervisor.start({
    idempotencyKey: "real-opencode-peers", repository: h.repo, execution: "peers",
    goal: "Complete local peer collaboration test", acceptance: ["Return fixture evidence"], maxAgents: 2,
  });
  for (let i = 0; i < 100 && ["queued", "running"].includes(h.store.run(peerRun.id).status); i++) {
    await supervisor.tick();
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(h.store.run(peerRun.id).status, "succeeded", JSON.stringify(supervisor.status(peerRun.id)));
  assert.ok(h.store.tasks(peerRun.id).every((task) => task.role !== "commander"));
  assert.ok(h.store.messages(peerRun.id).length > 0);
  assert.ok(h.store.investigations(peerRun.id).some((item) => item.status === "done"));
  assert.equal(invalidPeerCallSent, true);
  assert.equal(h.store.attempts(peerRun.id).reduce((sum, a) => sum + (a.coordinationErrors ?? 0), 0), 1);
  assert.equal(h.store.attempts(peerRun.id).reduce((sum, a) => sum + (a.submissionErrors ?? 0), 0), 0);
  const contributionRun = await supervisor.start({
    idempotencyKey: "real-opencode-contributions", repository: h.repo, execution: "peers",
    goal: "Complete local contribution assembly test", acceptance: ["Return fixture evidence"], maxAgents: 1,
    collaboration: { structured: { keys: ["fixture"], keyField: "key", collection: "records",
      recordSchema: { type: "object", properties: { key: { type: "string" }, value: { type: "integer" } },
        required: ["key", "value"], additionalProperties: false } } },
  });
  for (let i = 0; i < 100 && ["queued", "running"].includes(h.store.run(contributionRun.id).status); i++) {
    await supervisor.tick();
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(h.store.run(contributionRun.id).status, "succeeded", JSON.stringify(supervisor.status(contributionRun.id)));
  assert.equal(h.store.contributions(contributionRun.id).length, 1);
  assert.deepEqual(JSON.parse(h.store.run(contributionRun.id).result!.summary), { records: [{ key: "fixture", value: 1 }] });
  assert.equal(h.store.attempts(contributionRun.id).filter((a) => a.submission).length, 1);
  const binding = await supervisor.bridge.register({
    instanceId: "test-editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`,
    repository: h.repo,
  });
  const hostRun = await supervisor.start({
    idempotencyKey: "real-opencode-host-callback", repository: h.repo, hostBindingId: binding.id,
    goal: "Complete local host callback test", acceptance: ["Return fixture evidence"], maxAgents: 1,
  });
  for (let i = 0; i < 80 && ["queued", "running"].includes(h.store.run(hostRun.id).status); i++) {
    await supervisor.tick();
    await supervisor.bridge.tick();
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(h.store.run(hostRun.id).status, "succeeded", JSON.stringify(supervisor.status(hostRun.id)));
  assert.equal(hostNotified.size, 1);
  assert.equal(h.store.hostDeliveries(binding.id).filter((delivery) => delivery.kind === "progress").length, 1);
  assert.equal(h.store.hostDeliveries(binding.id).filter((delivery) => delivery.kind === "run-state").length, 1);
  assert.equal(callbacks.length, 2);
  assert.ok(callbacks.every((message) => message.includes(hostRun.id)));
  const git = async (...args: string[]) => (await promisify(execFile)("git", ["--no-pager", ...args], { cwd: h.repo })).stdout;
  await git("init");
  await writeFile(join(h.repo, "source.mjs"), firstSource);
  await writeFile(join(h.repo, "source.test.mjs"),
    'import test from "node:test"; import assert from "node:assert/strict"; import {total} from "./source.mjs"; test("sum",()=>assert.equal(total([1,2]),3));\n');
  await git("add", ".");
  await git("-c", "user.name=Swarm Test", "-c", "user.email=swarm@example.invalid", "commit", "-m", "Local fixture");
  const hostSupervisor = new Supervisor(h.store, h.config, runtime, new GitWorkspaces(h.config.dataDir), "test-secret", Date.now, hostAdapter);
  const hostManaged = await hostSupervisor.start({
    idempotencyKey: "real-opencode-host-managed", repository: h.repo, execution: "host", hostBindingId: binding.id,
    goal: "Complete a host-authored assignment", acceptance: ["Return fixture evidence"],
    mode: "code", host: { plan: plan(), maxRepairRounds: 1, autoApply: true },
  });
  const waitForReview = async () => {
    for (let i = 0; i < 80 && h.store.run(hostManaged.id).phase !== "reviewing"; i++) {
      await hostSupervisor.tick();
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(h.store.run(hostManaged.id).phase, "reviewing", JSON.stringify(hostSupervisor.status(hostManaged.id)));
    await hostSupervisor.bridge.tick();
    return h.store.hostCandidates(hostManaged.id).at(-1)!;
  };
  const candidate = await waitForReview();
  assert.equal(await readFile(join(h.repo, "source.mjs"), "utf8"), firstSource);
  await hostSupervisor.hostReview({
    runId: hostManaged.id, bindingId: binding.id, candidateId: candidate.id, patchHash: candidate.patchHash,
    decision: "rejected", evidence: ["Scripted host requests one repair round"], feedback: "Include final fixture evidence",
  });
  const repaired = await waitForReview();
  await hostSupervisor.hostReview({
    runId: hostManaged.id, bindingId: binding.id, candidateId: repaired.id, patchHash: repaired.patchHash,
    decision: "accepted", evidence: ["Host checked pinned local fixture evidence"], feedback: "Acceptance verified",
  });
  assert.equal(h.store.run(hostManaged.id).status, "succeeded");
  assert.deepEqual(h.store.tasks(hostManaged.id).map((task) => task.role), ["worker", "worker"]);
  assert.equal(h.store.attempts(hostManaged.id).length, 2);
  assert.equal(await readFile(join(h.repo, "source.mjs"), "utf8"), repairedSource);
  assert.equal(h.store.hostCandidate(repaired.id).application, "applied");
  await git("-c", "user.name=Swarm Test", "-c", "user.email=swarm@example.invalid", "commit",
    "-m", "Accepted disposable fixture", "-m", "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>");
  h.config.maxAttempts = 1;
  const dialogueRun = await hostSupervisor.start({
    idempotencyKey: "real-opencode-host-dialogue", repository: h.repo, execution: "host", hostBindingId: binding.id,
    goal: "Exercise midtask dialogue fixture", acceptance: ["Retain partial work and use host answer"],
    mode: "code", maxAgents: 1, host: { plan: plan() },
  });
  let replied = false;
  for (let i = 0; i < 160 && h.store.run(dialogueRun.id).phase !== "reviewing"; i++) {
    await hostSupervisor.tick();
    await hostSupervisor.bridge.tick();
    const q = h.store.hostQuestions(dialogueRun.id)[0];
    if (q && !replied && h.store.attempt(q.attemptId).status === "awaiting_host") {
      assert.ok(callbacks.some((message) => message.includes(dialogueRun.id) && message.includes("host_reply")));
      assert.equal(h.store.hostDeliveries(binding.id).find((d) => d.key === `question:${q.id}`)?.state, "delivered");
      const partialAttempt = h.store.attempt(q.attemptId);
      assert.match(await readFile(join(partialAttempt.workspace!, "source.mjs"), "utf8"), /beforeQuestion/);
      await hostSupervisor.hostReply({ runId: dialogueRun.id, bindingId: binding.id, questionId: q.id,
        expectedRevision: 0, text: "Yes, expose clarified=true and retain the prior export" });
      replied = true;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(replied, true, JSON.stringify({ status: hostSupervisor.status(dialogueRun.id),
    events: h.store.events(dialogueRun.id), dialogueSteps: [...dialogueSteps.values()] }));
  assert.equal(h.store.run(dialogueRun.id).phase, "reviewing", JSON.stringify(hostSupervisor.status(dialogueRun.id)));
  assert.equal(h.store.attempts(dialogueRun.id).length, 1);
  const dialogueAttempt = h.store.attempts(dialogueRun.id)[0]!;
  assert.equal(dialogueAttempt.generation, 1);
  assert.equal(h.store.hostQuestions(dialogueRun.id)[0]?.state, "acknowledged");
  assert.match(await readFile(join(dialogueAttempt.workspace!, "source.mjs"), "utf8"), /beforeQuestion.*\n.*clarified/s);
  const dialogueCandidate = h.store.hostCandidates(dialogueRun.id)[0]!;
  const verify = await promisify(execFile)(process.execPath, ["--test", "source.test.mjs"], {
    cwd: h.store.run(dialogueRun.id).integrationPath!,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.match(verify.stdout, /pass 1/);
  await hostSupervisor.hostReview({ runId: dialogueRun.id, bindingId: binding.id,
    candidateId: dialogueCandidate.id, patchHash: dialogueCandidate.patchHash, decision: "accepted",
    evidence: ["Independent Node fixture test passed after correlated question/reply"], feedback: "Retained exports and test checked" });
  assert.equal(h.store.run(dialogueRun.id).status, "succeeded");
  const testEnv = { ...process.env };
  delete testEnv.NODE_TEST_CONTEXT;
  const localTests = await promisify(execFile)(process.execPath, ["--test", "--test-reporter=spec", "source.test.mjs"], { cwd: h.repo, env: testEnv });
  assert.match(localTests.stdout, /pass 1/);
  const negativeOracle = await promisify(execFile)(process.execPath, ["--input-type=module", "-e",
    'import assert from "node:assert/strict"; import {total} from "./source.mjs"; assert.throws(()=>total([-1]),RangeError);'], { cwd: h.repo });
  assert.equal(negativeOracle.stderr, "");
  assert.ok(callbacks.some((message) => message.includes("Host review required")));
  const standalone = new OpenCodeRuntime(runtimeConfig, false);
  const standaloneId = await standalone.create(h.repo, "No shared-tools baseline", "commander", false);
  await standalone.dispatch(h.repo, standaloneId, "standalone denied-tools probe", model, "commander");
  for (let i = 0; i < 50; i++) {
    const observed = await standalone.inspect(h.repo, standaloneId);
    if (observed.state === "idle" && observed.finalText !== null) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  await standalone.abort(h.repo, standaloneId);
  assert.ok(standaloneTools);
  assert.equal(standaloneTools.some((name) => name.startsWith("swarm_memory_")), false);
});
