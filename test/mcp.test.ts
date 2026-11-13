import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { listenMcp } from "../src/mcp.js";
import { harness, checkpoint, plan, success } from "./helpers.js";
import { Supervisor } from "../src/supervisor.js";
import { randomUUID } from "node:crypto";
import type { HostAdapter } from "../src/host-adapter.js";
import { z } from "zod";

test("authenticated MCP tools accept durable work and survive client disconnection", async (t) => {
  const h = harness();
  const http = await listenMcp(h.supervisor, "test-control", 0);
  t.after(async () => { await http.close(); h.cleanup(); });
  const base = `http://127.0.0.1:${http.port}`;
  assert.equal((await fetch(`${base}/health`)).status, 401);
  assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${base}/health`, { headers: { authorization: "Bearer test-control", origin: "https://evil.test" } })).status, 403);
  const connect = async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer test-control" } },
    }));
    return client;
  };
  let client = await connect();
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === "run_start"));
  const response = await client.callTool({ name: "run_start", arguments: {
    idempotencyKey: "mcp-test", goal: "Inspect this repository", acceptance: ["Provide evidence"],
    repository: h.repo, maxAgents: 6,
  } });
  assert.notEqual(response.isError, true);
  const run = h.store.runs()[0]!;
  await client.close();
  await h.supervisor.tick();
  assert.equal(h.supervisor.status(run.id).activeAgents, 1);
  client = await connect();
  const status = await client.callTool({ name: "run_status", arguments: { runId: run.id } });
  assert.notEqual(status.isError, true);
  assert.ok(JSON.stringify(status).includes(run.id));
  const invalid = await client.callTool({ name: "run_control", arguments: { runId: run.id, action: "resume" } });
  assert.equal(invalid.isError, true);
  await client.close();
});

test("host MCP registration is administrator-only and workers can notify only their own bound run", async (t) => {
  const h = harness();
  h.config.hostBridge = { registryDir: "/unused", timeoutMs: 100, deliveryMinutes: 60 };
  const sent: string[] = [];
  const adapter: HostAdapter = {
    async endpoints() { return [{ instanceId: "editor", pid: 123, protocolVersion: "1.1.0" }]; },
    async validate() {},
    async receipt() { return false; },
    async deliver(_target, _id, message, beforeSend) { beforeSend(); sent.push(message); return "delivered"; },
  };
  const supervisor = new Supervisor(h.store, h.config, h.runtime, h.workspaces, "test-secret", Date.now, adapter);
  const http = await listenMcp(supervisor, "test-control", 0);
  const admin = new Client({ name: "host", version: "1" });
  const worker = new Client({ name: "worker", version: "1" });
  t.after(async () => { await admin.close(); await worker.close(); await http.close(); h.cleanup(); });
  const base = `http://127.0.0.1:${http.port}`;
  assert.equal((await fetch(`${base}/mcp`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "host_register", arguments: {} } }),
  })).status, 401);
  await admin.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: "Bearer test-control" } },
  }));
  await worker.connect(new StreamableHTTPClientTransport(new URL(`${base}/worker-mcp`)));
  const hostTools = (await admin.listTools()).tools.map((tool) => tool.name);
  const workerTools = (await worker.listTools()).tools.map((tool) => tool.name);
  assert.ok(hostTools.includes("host_register") && hostTools.includes("host_probe"));
  for (const name of ["host_reply", "host_rebind", "host_direct", "host_candidate", "host_review", "host_apply", "host_terminal_claim", "host_terminal_ack"]) {
    assert.ok(hostTools.includes(name));
    assert.ok(!workerTools.includes(name));
  }
  assert.ok(workerTools.includes("host_notify") && !workerTools.includes("host_register") && !workerTools.includes("host_probe"));
  const registered = await admin.callTool({ name: "host_register", arguments: {
    instanceId: "editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  } });
  assert.notEqual(registered.isError, true);
  const content = z.array(z.object({ type: z.literal("text"), text: z.string() })).parse(registered.content);
  const bindingId = z.object({ id: z.string() }).parse(JSON.parse(content[0]!.text) as unknown).id;
  const run = await supervisor.start({
    idempotencyKey: "with-host", goal: "Test", acceptance: ["Prove result"], repository: h.repo, hostBindingId: bindingId,
  });
  await supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  const capability = supervisor.capability(attempt);
  assert.equal((await worker.callTool({ name: "host_notify", arguments: {
    capability: `${attempt.id}.forged`, key: "blocked",
  } })).isError, true);
  assert.notEqual((await worker.callTool({ name: "host_notify", arguments: { capability, key: "blocked" } })).isError, true);
  await supervisor.bridge.tick();
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.includes(run.id));
  assert.ok(!sent[0]!.includes(capability));
  await supervisor.control(run.id, "cancel");
  assert.equal((await worker.callTool({ name: "host_notify", arguments: { capability, key: "late" } })).isError, true);
  await admin.callTool({ name: "host_revoke", arguments: { bindingId } });
  assert.equal((await admin.callTool({ name: "host_probe", arguments: { bindingId, key: "late" } })).isError, true);
});

test("worker endpoint has no control tools and enforces attempt capability", async (t) => {
  const h = harness();
  const http = await listenMcp(h.supervisor, "test-control", 0);
  const worker = new Client({ name: "worker", version: "1" });
  t.after(async () => { await worker.close(); await http.close(); h.cleanup(); });
  const run = await h.start();
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  await worker.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/worker-mcp`)));
  const tools = (await worker.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(tools.sort(), ["contribution_publish", "host_ack", "host_question", "host_updates", "investigation", "memory_publish", "memory_query", "peer_message", "peer_updates", "plan_submit", "result_submit", "task_checkpoint", "work_claim"]);
  const controlCalls = [
    { name: "run_start", arguments: { idempotencyKey: "unauthorized-worker-run",
      goal: "Must not run", acceptance: ["Denied"], repository: h.repo } },
    { name: "run_list", arguments: {} },
    { name: "run_status", arguments: { runId: run.id } },
    { name: "run_events", arguments: { runId: run.id } },
    { name: "run_result", arguments: { runId: run.id } },
    { name: "run_control", arguments: { runId: run.id, action: "cancel" } },
  ];
  for (const call of controlCalls) {
    const response = await worker.callTool(call);
    assert.equal(response.isError, true, `${call.name} must be unavailable to workers`);
    assert.doesNotMatch(JSON.stringify(response), /Complete a bounded task/);
  }
  assert.equal(h.store.runs().length, 1, "Worker cannot create a run");
  assert.equal(h.store.run(run.id).status, "running", "Worker cannot cancel a run");
  const invalid = await worker.callTool({ name: "task_checkpoint", arguments: {
    capability: `${attempt.id}.forged`, checkpoint,
  } });
  assert.equal(invalid.isError, true);
  const valid = await worker.callTool({ name: "task_checkpoint", arguments: {
    capability: h.supervisor.capability(attempt), checkpoint,
  } });
  assert.notEqual(valid.isError, true);
  assert.deepEqual(h.store.task(attempt.taskId).checkpoint, checkpoint);
  const capability = h.supervisor.capability(attempt);
  const malformed = await worker.callTool({ name: "plan_submit", arguments: { capability, plan: {
    tasks: [{ key: "missing", title: "Test", instructions: "Test", acceptance: ["Prove"] }],
  } } });
  assert.equal(malformed.isError, true);
  assert.equal(h.store.attempt(attempt.id).submission, undefined);
  const wrongRole = await worker.callTool({ name: "result_submit", arguments: { capability, result: success } });
  assert.equal(wrongRole.isError, true);
  const invalidGraph = plan(1);
  invalidGraph.tasks[0]!.dependsOn = ["missing"];
  assert.equal((await worker.callTool({ name: "plan_submit", arguments: { capability, plan: invalidGraph } })).isError, true);
  const accepted = await worker.callTool({ name: "plan_submit", arguments: { capability, plan: plan() } });
  assert.notEqual(accepted.isError, true);
  assert.deepEqual(h.store.attempt(attempt.id).submission, plan());
  assert.notEqual((await worker.callTool({ name: "plan_submit", arguments: { capability, plan: plan() } })).isError, true);
  assert.equal((await worker.callTool({ name: "plan_submit", arguments: { capability, plan: plan(2) } })).isError, true);
  assert.equal(h.store.run(run.id).status, "running");
  await h.supervisor.control(run.id, "cancel");
  const stale = await worker.callTool({ name: "memory_query", arguments: {
    capability: h.supervisor.capability(attempt),
  } });
  assert.equal(stale.isError, true);
  assert.equal((await worker.callTool({ name: "plan_submit", arguments: { capability, plan: plan() } })).isError, true);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "cancelled");
  assert.equal(h.store.tasks(run.id).length, 1);
});

test("MCP question/reply is scoped, acknowledged and automatically continued", async (t) => {
  const adapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, _message, before) { before(); return "delivered"; },
  };
  const h = harness(9, adapter);
  const http = await listenMcp(h.supervisor, "test-control", 0);
  const admin = new Client({ name: "host", version: "1" });
  const worker = new Client({ name: "worker", version: "1" });
  t.after(async () => { await admin.close(); await worker.close(); await http.close(); h.cleanup(); });
  const base = `http://127.0.0.1:${http.port}`;
  await admin.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: "Bearer test-control" } },
  }));
  await worker.connect(new StreamableHTTPClientTransport(new URL(`${base}/worker-mcp`)));
  const binding = await h.supervisor.bridge.register({
    instanceId: "editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const run = await h.start({ execution: "host", hostBindingId: binding.id, host: { plan: plan() } });
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  const capability = h.supervisor.capability(attempt);
  await worker.callTool({ name: "host_updates", arguments: { capability } });
  await worker.callTool({ name: "host_ack", arguments: { capability, revision: 0 } });
  assert.equal((await worker.callTool({ name: "host_question", arguments: {
    capability: `${attempt.id}.forged`, key: "policy", text: "Which behavior?", checkpoint,
  } })).isError, true);
  assert.notEqual((await worker.callTool({ name: "host_question", arguments: {
    capability, key: "policy", text: "Which behavior?", checkpoint,
  } })).isError, true);
  Object.assign(h.runtime.session(attempt.sessionId!), { state: "idle", finalText: "Awaiting host" });
  await h.supervisor.tick();
  const questionId = h.store.hostQuestions(run.id)[0]!.id;
  assert.notEqual((await admin.callTool({ name: "host_reply", arguments: {
    runId: run.id, bindingId: binding.id, questionId, expectedRevision: 0, text: "Use documented behavior",
  } })).isError, true);
  await h.supervisor.tick();
  assert.equal(h.runtime.sessions.size, 1);
  assert.equal((await worker.callTool({ name: "result_submit", arguments: { capability, result: success } })).isError, true);
  await worker.callTool({ name: "host_updates", arguments: { capability } });
  assert.notEqual((await worker.callTool({ name: "host_ack", arguments: { capability, revision: 1 } })).isError, true);
  assert.notEqual((await worker.callTool({ name: "result_submit", arguments: { capability, result: success } })).isError, true);
  h.runtime.finish(attempt.sessionId!, success); await h.supervisor.tick();
  assert.equal(h.store.run(run.id).phase, "reviewing");
  assert.equal(h.store.hostQuestion(questionId).state, "acknowledged");
});
