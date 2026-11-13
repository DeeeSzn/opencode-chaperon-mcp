import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { harness, checkpoint, success } from "./helpers.js";
import type { Attempt } from "../src/domain.js";
import { listenMcp } from "../src/mcp.js";

test("peers start together without a commander, freeze on candidate and independently verify across restart", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 3 });
  await h.supervisor.tick();
  const peers = h.store.attempts(run.id);
  assert.equal(peers.length, 3);
  assert.equal(h.supervisor.status(run.id).activeAgents, 3);
  assert.ok(h.store.tasks(run.id).every((task) => task.role === "worker" && !task.dependsOn.length));
  assert.ok(peers.every((p) => p.prompt.includes("PEER MODE") && p.prompt.includes("peer_updates")));
  const candidate = peers[0]!;
  h.supervisor.checkpoint(h.supervisor.capability(peers[1]!), checkpoint);
  h.runtime.finish(candidate.sessionId!, success);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).candidateAttemptId, candidate.id);
  assert.equal(h.store.run(run.id).phase, "verifying");
  assert.throws(() => h.supervisor.publish(h.supervisor.capability(peers[1]!), {
    title: "late", summary: "late", evidence: [], kind: "observation",
  }), /fenced/);
  const dispatchCount = h.runtime.dispatches.length;
  h.restart();
  await h.supervisor.tick();
  assert.equal(h.runtime.dispatches.length, dispatchCount + 1);
  const verifier = h.store.attempts(run.id).at(-1)!;
  assert.equal(h.store.task(verifier.taskId).role, "verifier");
  assert.match(verifier.prompt, new RegExp(candidate.id));
  assert.equal(h.supervisor.status(run.id).activeAgents, 1);
  h.runtime.finish(verifier.sessionId!, success);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.equal(h.supervisor.status(run.id).activeAgents, 0);
  assert.equal(h.store.task(peers[1]!.taskId).checkpoint?.summary, checkpoint.summary);
});

for (const finalOutcome of ["success", "failure"] as const) {
test(`rejected candidate feeds evidence back and ends with bounded ${finalOutcome}`, async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.config.models.worker = { providerID: "test", modelID: "economy" };
  h.config.models.strong = { providerID: "test", modelID: "strong" };
  const run = await h.start({ execution: "peers", maxAgents: 2 });
  await h.supervisor.tick();
  h.runtime.finish(h.store.attempts(run.id)[0]!.sessionId!, success);
  await h.supervisor.tick();
  await h.supervisor.tick();
  const verifier = h.store.attempts(run.id).at(-1)!;
  h.runtime.finish(verifier.sessionId!, {
    ...success, outcome: "failure", summary: "Boundary reproduction still fails", evidence: ["boundary.test: assertion failed"],
  });
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).phase, "working");
  assert.equal(h.store.run(run.id).status, "running");
  assert.equal(h.store.run(run.id).candidateAttemptId, undefined);
  const resumed = h.store.attempts(run.id).filter((a) => a.status === "running");
  assert.equal(resumed.length, 2);
  assert.ok(resumed.every((a) => a.prompt.includes("Boundary reproduction still fails")));
  assert.ok(resumed.every((a) => a.model.modelID === "economy"));
  h.runtime.finish(resumed[0]!.sessionId!, success);
  await h.supervisor.tick();
  await h.supervisor.tick();
  const secondVerifier = h.store.attempts(run.id).at(-1)!;
  h.runtime.finish(secondVerifier.sessionId!, { ...success, outcome: finalOutcome, summary: "Second independent verdict" });
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, finalOutcome === "success" ? "succeeded" : "blocked");
  if (finalOutcome === "failure") assert.match(h.store.run(run.id).reason!, /attempt limits exhausted/);
});
}

test("claims are exclusive, renewable, durable and reclaimed after lease expiry or cancellation", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 2 });
  await h.supervisor.tick();
  const [a, b] = h.store.attempts(run.id) as [Attempt, Attempt];
  const tokenA = h.supervisor.capability(a), tokenB = h.supervisor.capability(b);
  const proposal = { action: "propose", key: "cache-key", title: "Cache hypothesis", summary: "Check cache normalization" };
  h.supervisor.investigate(tokenA, proposal);
  h.supervisor.investigate(tokenA, { action: "claim", key: "cache-key" });
  assert.throws(() => h.supervisor.investigate(tokenB, { action: "claim", key: "cache-key" }), /another live peer/);
  h.restart();
  h.supervisor.investigate(tokenA, { action: "claim", key: "cache-key" });
  assert.equal(h.supervisor.updates(tokenB).investigations[0]!.owner, a.id);
  h.advance(h.config.leaseMs + 1);
  await h.supervisor.tick();
  h.supervisor.investigate(tokenB, { action: "claim", key: "cache-key" });
  assert.throws(() => h.supervisor.investigate(tokenA, {
    action: "conclude", key: "cache-key", summary: "Not cache", evidence: ["reproduction"],
  }), /another live peer/);
  const completed = h.supervisor.investigate(tokenB, {
    action: "conclude", key: "cache-key", summary: "Cache hypothesis disproven", evidence: ["reproduction"],
  });
  assert.equal(completed.status, "done");
  const foreign = await h.start({ idempotencyKey: "foreign", execution: "peers", maxAgents: 1 });
  await h.supervisor.tick();
  assert.throws(() => h.supervisor.message(tokenA, { key: "foreign", to: h.store.tasks(foreign.id)[0]!.id,
    text: "Cross-run message" }), /not a task in this run/);
  await h.supervisor.control(run.id, "cancel");
  assert.throws(() => h.supervisor.message(tokenA, { key: "late", text: "late" }), /fenced/);
  assert.throws(() => h.supervisor.updates(tokenA), /fenced/);
  assert.throws(() => h.supervisor.investigate(tokenA, proposal), /fenced/);
});

test("peer cap and reported budget apply before accepting a candidate", async (t) => {
  const h = harness(2); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 3, maxTokens: 100 });
  await h.supervisor.tick();
  assert.equal(h.supervisor.status(run.id).activeAgents, 2);
  const a = h.store.attempts(run.id)[0]!;
  assert.throws(() => h.supervisor.submit(h.supervisor.capability(a), "result",
    { ...success, evidence: [] }), /requires.*evidence/);
  h.runtime.session(a.sessionId!).tokens = 100;
  h.runtime.finish(a.sessionId!, success);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.match(h.store.run(run.id).reason!, /usage budget/);
  assert.equal(h.store.run(run.id).candidateAttemptId, undefined);
});

test("one exhausted peer does not stop another useful peer", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.config.maxAttempts = 1;
  const run = await h.start({ execution: "peers", maxAgents: 2 });
  await h.supervisor.tick();
  const [a, b] = h.store.attempts(run.id) as [Attempt, Attempt];
  h.runtime.finish(a.sessionId!, { ...success, outcome: "failure", summary: "Hypothesis disproven; no candidate" });
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "running");
  assert.equal(h.store.attempt(a.id).status, "failed");
  assert.equal(h.store.attempt(b.id).status, "running");
  h.runtime.finish(b.sessionId!, success);
  await h.supervisor.tick();
  const verifier = h.store.attempts(run.id).at(-1)!;
  h.runtime.finish(verifier.sessionId!, success);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
});

test("pause resumes remaining useful peers without retrying exhausted peers", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.config.maxAttempts = 2;
  const run = await h.start({ execution: "peers", maxAgents: 2 });
  await h.supervisor.tick();
  const [a, b] = h.store.attempts(run.id) as [Attempt, Attempt];
  h.runtime.finish(a.sessionId!, { ...success, outcome: "failure" });
  await h.supervisor.tick();
  const retry = h.store.attempts(run.id).find((p) => p.taskId === a.taskId && p.id !== a.id)!;
  h.runtime.finish(retry.sessionId!, { ...success, outcome: "failure" });
  await h.supervisor.tick();
  await h.supervisor.control(run.id, "pause");
  await h.supervisor.tick();
  await h.supervisor.tick();
  await h.supervisor.control(run.id, "resume");
  await h.supervisor.tick();
  const remaining = h.store.attempts(run.id).filter((p) => p.status === "running");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]!.taskId, b.taskId);
  assert.equal(h.store.task(a.taskId).attemptCount, 2);
});

for (const stage of ["capture", "integration", "rejection"] as const) {
test(`cancellation during peer ${stage} cannot dispatch or publish a stale candidate`, async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 1 });
  await h.supervisor.tick();
  const cancel = async () => { await h.supervisor.control(run.id, "cancel"); return null; };
  if (stage === "capture") h.workspaces.capture = cancel;
  if (stage === "integration") h.workspaces.integrate = async () => { await cancel(); };
  h.runtime.finish(h.store.attempts(run.id)[0]!.sessionId!, success);
  await h.supervisor.tick();
  if (stage === "rejection") {
    const verifier = h.store.attempts(run.id).at(-1)!;
    h.workspaces.capture = cancel;
    h.runtime.finish(verifier.sessionId!, { ...success, outcome: "failure" });
    await h.supervisor.tick();
  }
  assert.equal(h.store.run(run.id).status, "cancelled");
  assert.equal(h.store.run(run.id).result, null);
  const count = h.runtime.dispatches.length;
  await h.supervisor.tick();
  assert.equal(h.runtime.dispatches.length, count);
  assert.equal(h.store.events(run.id).filter((e) => e.type === "peer.candidate_rejected").length, 0);
});
}

test("peer collaboration tools reject staged runs", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  assert.throws(() => h.supervisor.updates(h.supervisor.capability(h.store.attempts(run.id)[0]!)), /execution=peers/);
});

test("peer MCP delivers paged persistent findings and idempotent addressed messages without control access", async (t) => {
  const h = harness();
  const http = await listenMcp(h.supervisor, "test-control", 0);
  const client = new Client({ name: "peer-test", version: "1" });
  t.after(async () => { await client.close(); await http.close(); h.cleanup(); });
  const run = await h.start({ execution: "peers", maxAgents: 2 });
  await h.supervisor.tick();
  const [a, b] = h.store.attempts(run.id) as [Attempt, Attempt];
  const capability = h.supervisor.capability(a), other = h.supervisor.capability(b);
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/worker-mcp`)));
  const sent = await client.callTool({ name: "peer_message", arguments: {
    capability, key: "repro", to: b.taskId, text: "Reproduces only on a cache hit",
  } });
  assert.notEqual(sent.isError, true);
  const duplicate = h.supervisor.message(capability, { key: "repro", to: b.taskId, text: "Reproduces only on a cache hit" });
  assert.equal(h.store.messages(run.id).length, 1);
  assert.equal(duplicate.recipient, b.taskId);
  assert.throws(() => h.supervisor.message(capability, { key: "repro", text: "different" }), /different content/);
  for (let i = 0; i < 55; i++) h.supervisor.message(capability, { key: `update-${i}`, text: `Evidence ${i}` });
  h.supervisor.publish(capability, { title: "Input detail", summary: "Cache key lacks normalization",
    evidence: ["cache.ts:10"], kind: "observation" });
  h.restart();
  let after = 0;
  const updates: unknown[] = [];
  while (true) {
    const page = h.supervisor.updates(other, after);
    updates.push(...page.updates);
    after = page.cursor;
    if (!page.more) break;
  }
  assert.ok(JSON.stringify(updates).includes("Reproduces only on a cache hit"));
  assert.ok(JSON.stringify(updates).includes("Cache key lacks normalization"));
  assert.ok(!JSON.stringify(h.supervisor.updates(capability)).includes("Reproduces only on a cache hit"));
  assert.equal(h.supervisor.updates(other, after).updates.length, 0);
  const malformed = await client.callTool({ name: "investigation", arguments: {
    capability: other, action: "conclude", key: "x", summary: "No evidence", evidence: [],
  } });
  assert.equal(malformed.isError, true);
});

test("flat peer tools correct captured string arguments once and enforce a durable shared error ceiling", async (t) => {
  const h = harness();
  let http = await listenMcp(h.supervisor, "test-control", 0);
  let client = new Client({ name: "flat-contract-test", version: "1" });
  t.after(async () => { await client.close(); await http.close(); h.cleanup(); });
  const run = await h.start({ execution: "peers", maxAgents: 2 });
  await h.supervisor.tick();
  const [a, b] = h.store.attempts(run.id) as [Attempt, Attempt];
  const capability = h.supervisor.capability(a), other = h.supervisor.capability(b);
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/worker-mcp`)));
  const tools = (await client.listTools()).tools;
  const investigation = tools.find((tool) => tool.name === "investigation")!.inputSchema;
  assert.ok(investigation.properties?.action);
  assert.equal(investigation.properties?.command, undefined);
  assert.equal(investigation.additionalProperties, false);
  assert.ok(!JSON.stringify(investigation).includes("anyOf"));
  const message = tools.find((tool) => tool.name === "peer_message")!.inputSchema;
  assert.equal(message.properties?.message, undefined);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const restart = async () => {
    await client.close();
    await http.close();
    h.restart();
    http = await listenMcp(h.supervisor, "test-control", 0);
    client = new Client({ name: "flat-contract-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/worker-mcp`)));
  };
  const decode = (result: Awaited<ReturnType<typeof call>>) => {
    const item = z.array(z.object({ type: z.literal("text"), text: z.string() })).parse(result.content);
    return z.object({ retryAllowed: z.boolean(), errors: z.number() }).parse(JSON.parse(item[0]!.text));
  };
  const proposal = { action: "propose", key: "cache-key", title: "Cache hypothesis", summary: "Check normalization" };
  const captured = await call("investigation", { capability, command: JSON.stringify(proposal) });
  assert.equal(captured.isError, true);
  assert.equal(decode(captured).retryAllowed, true);
  assert.equal(h.store.investigations(run.id).length, 0);
  assert.notEqual((await call("investigation", { capability, ...proposal })).isError, true);
  assert.notEqual((await call("investigation", { capability, action: "claim", key: "cache-key" })).isError, true);
  assert.notEqual((await call("peer_message", { capability, key: "finding", text: "Reproduction: cache.ts:10" })).isError, true);
  assert.notEqual((await call("investigation", { capability, action: "conclude", key: "cache-key",
    summary: "Confirmed root cause", evidence: ["cache.ts:10"] })).isError, true);
  // Success does not reset a lifetime limit and a new connection cannot reset it.
  await restart();
  const second = await call("peer_message", { capability, message: JSON.stringify({ key: "finding-2", text: "Malformed" }) });
  assert.equal(second.isError, true);
  assert.equal(decode(second).retryAllowed, false);
  await restart();
  const count = h.store.events(run.id).filter((e) => e.type === "peer.coordination_error").length;
  for (let i = 0; i < 3; i++) {
    const blocked = await call("investigation", { capability, ...proposal, key: `followup-${i}` });
    assert.equal(blocked.isError, true);
    assert.equal(decode(blocked).errors, 2);
    assert.equal(decode(blocked).retryAllowed, false);
  }
  assert.equal(h.store.events(run.id).filter((e) => e.type === "peer.coordination_error").length, count);
  assert.equal(h.store.investigations(run.id).length, 1);
  assert.equal(h.store.messages(run.id).length, 1);
  assert.equal(h.supervisor.updates(capability).coordination.writesDisabled, true);
  assert.notEqual((await call("peer_message", { capability: other, key: "other", text: "Independent finding" })).isError, true);
  assert.equal(h.store.attempt(b.id).coordinationErrors, undefined);
  assert.notEqual((await call("task_checkpoint", { capability, checkpoint })).isError, true);
  assert.notEqual((await call("result_submit", { capability, result: success })).isError, true);
  h.runtime.session(a.sessionId!).state = "idle";
  await h.supervisor.tick();
  await h.supervisor.tick();
  const verifier = h.store.attempts(run.id).at(-1)!;
  assert.equal(h.store.task(verifier.taskId).role, "verifier");
  h.runtime.finish(verifier.sessionId!, success);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.notEqual((await call("peer_message", { capability: other, key: "stale", text: "No writes" })).isError, false);
  assert.equal(h.store.messages(run.id).length, 2);
});

test("peer write errors reject wrong action fields, empty evidence, conflicts and forged capabilities without changing state", async (t) => {
  const h = harness();
  const http = await listenMcp(h.supervisor, "test-control", 0);
  const client = new Client({ name: "flat-validation-test", version: "1" });
  t.after(async () => { await client.close(); await http.close(); h.cleanup(); });
  const run = await h.start({ execution: "peers", maxAgents: 3 });
  await h.supervisor.tick();
  const [a, b, c] = h.store.attempts(run.id) as [Attempt, Attempt, Attempt];
  const capability = h.supervisor.capability(a), other = h.supervisor.capability(b);
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/worker-mcp`)));
  const call = (args: Record<string, unknown>) => client.callTool({ name: "investigation", arguments: args });
  for (const command of [
    { action: "conclude", key: "cache-key", summary: "Unsupported", evidence: [] },
    { action: "claim", key: "cache-key", title: "Invalid unused title" },
  ]) {
    assert.equal((await call({ capability: `${a.id}.forged`, ...command })).isError, true);
  }
  assert.equal(h.store.attempt(a.id).coordinationErrors, undefined);
  assert.equal((await call({ capability, action: "conclude", key: "cache-key", summary: "Unsupported", evidence: [] })).isError, true);
  assert.equal((await call({ capability, action: "claim", key: "cache-key", title: "Invalid unused title" })).isError, true);
  assert.equal(h.store.attempt(a.id).coordinationErrors, 2);
  assert.equal(h.store.investigations(run.id).length, 0);
  assert.notEqual((await call({ capability: other, action: "propose", key: "cache-key", title: "Cache", summary: "Evidence" })).isError, true);
  assert.notEqual((await call({ capability: other, action: "claim", key: "cache-key" })).isError, true);
  assert.equal((await call({ capability: h.supervisor.capability(c), action: "claim", key: "cache-key" })).isError, true);
  assert.equal(h.store.attempt(c.id).coordinationErrors, 1);
  assert.equal(h.store.investigations(run.id)[0]!.owner, b.id);
  const before = h.store.attempt(b.id).coordinationErrors;
  await h.supervisor.control(run.id, "cancel");
  assert.equal((await call({ capability: other, action: "release", key: "cache-key" })).isError, true);
  assert.equal(h.store.attempt(b.id).coordinationErrors, before);
});
