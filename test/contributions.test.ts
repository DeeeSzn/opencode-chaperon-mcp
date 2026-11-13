import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { harness, success } from "./helpers.js";
import { listenMcp } from "../src/mcp.js";
import type { Attempt } from "../src/domain.js";

const structured = (keys = ["a", "b"]) => ({ structured: {
  keys, keyField: "key", collection: "records",
  recordSchema: { type: "object", required: ["key", "value"], additionalProperties: false,
    properties: { key: { type: "string" }, value: { type: "integer" } } },
} });
type Harness = ReturnType<typeof harness>;
function publish(h: Harness, attempt: Attempt, key: string, value: number, resolves?: string[]) {
  const capability = h.supervisor.capability(attempt);
  return h.supervisor.contribute(capability, { capability, key, summary: `Checked ${key}`,
    evidence: [`${key}:1`], recordJson: JSON.stringify({ key, value }), ...(resolves ? { resolves } : {}) });
}

test("atomic claims, partial persistence, exact assembly and independent verification survive restart", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 3, collaboration: structured() });
  await h.supervisor.tick();
  const [a, b, c] = h.store.attempts(run.id) as [Attempt, Attempt, Attempt];
  const claims = await Promise.all([a, b, c].map(async (attempt) => {
    const capability = h.supervisor.capability(attempt);
    return h.supervisor.claimWork(capability, { capability });
  }));
  assert.deepEqual(claims.map((v) => "key" in v ? v.key : null), ["a", "b", null]);
  assert.equal(claims[2]!.claimed, false);
  assert.equal(h.supervisor.claimWork(h.supervisor.capability(a), { capability: h.supervisor.capability(a) }).key, "a");
  publish(h, a, "a", 1);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "running");
  assert.equal(h.store.run(run.id).phase, "working");
  assert.equal(h.store.run(run.id).result, null);
  assert.throws(() => h.supervisor.submit(h.supervisor.capability(a), "result", success), /Publish structured contributions/);
  h.restart();
  assert.equal(h.supervisor.status(run.id).progress?.completed.length, 1);
  const id = publish(h, b, "b", 2).id;
  assert.equal(publish(h, b, "b", 2).id, id);
  assert.equal(h.store.contributions(run.id).length, 2);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).phase, "verifying");
  assert.equal(h.store.run(run.id).status, "running");
  const pinned = h.store.run(run.id).assembledResult!.summary;
  assert.deepEqual(JSON.parse(pinned), { records: [{ key: "a", value: 1 }, { key: "b", value: 2 }] });
  assert.throws(() => publish(h, a, "a", 3), /fenced/);
  h.restart();
  await h.supervisor.tick();
  await h.supervisor.tick();
  const verifier = h.store.attempts(run.id).at(-1)!;
  assert.equal(h.store.task(verifier.taskId).role, "verifier");
  assert.equal(h.supervisor.status(run.id).activeAgents, 1);
  assert.match(verifier.prompt, /rejectedKeys/);
  h.runtime.finish(verifier.sessionId!, { ...success, summary: "Checked both records against source" });
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.equal(h.store.run(run.id).result!.summary, pinned);
  assert.equal(h.store.attempt(verifier.id).result!.summary, "Checked both records against source");
});

test("conflicts retain both versions and prevent assembly until an explicit complete resolution", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 2, collaboration: structured() });
  await h.supervisor.tick();
  const [a, b] = h.store.attempts(run.id) as [Attempt, Attempt];
  const ca = h.supervisor.capability(a), cb = h.supervisor.capability(b);
  h.supervisor.claimWork(ca, { capability: ca, key: "a" });
  const first = publish(h, a, "a", 1);
  assert.equal(h.supervisor.claimWork(cb, { capability: cb, key: "a" }).claimed, false);
  h.supervisor.claimWork(cb, { capability: cb, key: "a", challenge: true });
  const second = publish(h, b, "a", 2);
  h.supervisor.claimWork(ca, { capability: ca, key: "b" });
  publish(h, a, "b", 3);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).phase, "working");
  assert.deepEqual(h.supervisor.status(run.id).progress?.conflicts, ["a"]);
  h.restart();
  assert.equal(h.supervisor.updates(cb).contributions?.length, 3);
  h.supervisor.claimWork(cb, { capability: cb, key: "a" });
  assert.throws(() => publish(h, b, "a", 2, [second.id]), /every current/);
  const resolution = publish(h, b, "a", 2, [first.id, second.id]);
  assert.equal(publish(h, b, "a", 2, [second.id, first.id]).id, resolution.id);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).phase, "verifying");
  assert.equal(h.store.contributions(run.id).length, 4);
  assert.equal(h.supervisor.status(run.id).contributions.length, 2);
});

test("claim expiry/reclaim, schema validation, bounded claims and fenced capabilities", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 2, collaboration: structured() });
  await h.supervisor.tick();
  const [a, b] = h.store.attempts(run.id) as [Attempt, Attempt];
  const ca = h.supervisor.capability(a), cb = h.supervisor.capability(b);
  h.supervisor.claimWork(ca, { capability: ca, key: "a" });
  assert.equal(h.supervisor.claimWork(ca, { capability: ca, key: "b", challenge: true }).key, "a");
  assert.equal(h.supervisor.claimWork(cb, { capability: cb, key: "a" }).claimed, false);
  assert.throws(() => publish(h, b, "b", 1), /Claim or renew/);
  assert.throws(() => h.supervisor.contribute(ca, { capability: ca, key: "a", summary: "bad",
    evidence: ["a:1"], recordJson: '{"key":"a","value":"bad"}' }), /violates declared schema/);
  assert.throws(() => h.supervisor.contribute(ca, { capability: ca, key: "a", summary: "bad",
    evidence: ["a:1"], recordJson: '{"key":"b","value":1}' }), /key does not match/);
  assert.throws(() => h.supervisor.contribute(ca, { capability: ca, key: "a", summary: "bad",
    evidence: ["a:1"], recordJson: "not json" }), SyntaxError);
  assert.equal(h.store.contributions(run.id).length, 0);
  h.advance(300001);
  await h.supervisor.tick();
  assert.equal(h.supervisor.claimWork(cb, { capability: cb, key: "a" }).claimed, true);
  assert.throws(() => publish(h, a, "a", 1), /Claim or renew/);
  publish(h, b, "a", 1);
  assert.throws(() => h.supervisor.claimWork(`${a.id}.forged`, { capability: ca }), /Invalid attempt/);
  await h.supervisor.control(run.id, "cancel");
  assert.throws(() => publish(h, b, "a", 2), /fenced/);
  h.restart();
  assert.equal(h.store.contributions(run.id).length, 1);
});

test("verifier rejection reopens only incorrect keys and requires a fresh checked candidate", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 1, collaboration: structured() });
  await h.supervisor.tick();
  const a = h.store.attempts(run.id)[0]!;
  const ca = h.supervisor.capability(a);
  for (const key of ["a", "b"]) {
    h.supervisor.claimWork(ca, { capability: ca, key });
    publish(h, a, key, 1);
  }
  await h.supervisor.tick(); await h.supervisor.tick(); await h.supervisor.tick();
  const verifier = h.store.attempts(run.id).at(-1)!;
  const cv = h.supervisor.capability(verifier);
  assert.throws(() => h.supervisor.submit(cv, "result", { ...success, outcome: "failure" }), /rejectedKeys/);
  assert.throws(() => h.supervisor.submit(cv, "result", { ...success, outcome: "failure", rejectedKeys: ["unknown"] }), /rejectedKeys/);
  h.runtime.finish(verifier.sessionId!, { ...success, outcome: "failure", summary: "Incorrect a",
    rejectedKeys: ["a"], evidence: ["a:1 actually has value 2"] });
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).phase, "working");
  assert.deepEqual(h.supervisor.status(run.id).progress?.missing, ["a"]);
  assert.deepEqual(h.supervisor.status(run.id).progress?.completed, ["b"]);
  const replacement = h.store.attempts(run.id).at(-1)!;
  const cap = h.supervisor.capability(replacement);
  assert.match(replacement.prompt, /Incorrect a/);
  assert.equal(h.supervisor.claimWork(cap, { capability: cap }).key, "a");
  publish(h, replacement, "a", 2);
  await h.supervisor.tick(); await h.supervisor.tick(); await h.supervisor.tick();
  const secondVerifier = h.store.attempts(run.id).at(-1)!;
  h.runtime.finish(secondVerifier.sessionId!, success);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.deepEqual(JSON.parse(h.store.run(run.id).result!.summary),
    { records: [{ key: "a", value: 2 }, { key: "b", value: 1 }] });
});

test("progress rounds fence and drain before retry, reserve blocks incomplete exploration explicitly", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", maxAgents: 1, collaboration: { ...structured(), roundTokens: 1000 } });
  await h.supervisor.tick();
  const original = h.store.attempts(run.id)[0]!;
  h.runtime.session(original.sessionId!).tokens = 1001;
  await h.supervisor.tick();
  assert.equal(h.store.attempt(original.id).status, "failed");
  assert.equal(h.supervisor.status(run.id).activeAgents, 1);
  assert.throws(() => publish(h, original, "a", 1), /fenced/);
  const successor = h.store.attempts(run.id).at(-1)!;
  assert.match(successor.prompt, /without durable progress/);
  const capability = h.supervisor.capability(successor);
  h.supervisor.claimWork(capability, { capability, key: "a" });
  publish(h, successor, "a", 1);
  h.runtime.session(successor.sessionId!).tokens = 999;
  await h.supervisor.tick();
  assert.equal(h.store.attempt(successor.id).status, "running");

  const reserved = harness(); t.after(() => reserved.cleanup());
  const limited = await reserved.start({ execution: "peers", maxAgents: 1, maxTokens: 10000, collaboration: structured() });
  await reserved.supervisor.tick();
  reserved.runtime.session(reserved.store.attempts(limited.id)[0]!.sessionId!).tokens = 7500;
  await reserved.supervisor.tick();
  assert.equal(reserved.store.run(limited.id).status, "blocked");
  assert.match(reserved.store.run(limited.id).reason!, /verification reserve preserved/);
  assert.equal(reserved.store.run(limited.id).result, null);
});

test("generic code findings survive restart but never auto-merge patches or bypass a complete candidate", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ execution: "peers", mode: "code", maxAgents: 2, collaboration: {} });
  await h.supervisor.tick();
  const a = h.store.attempts(run.id)[0]!, cap = h.supervisor.capability(a);
  h.supervisor.claimWork(cap, { capability: cap, key: "boundary", title: "Check bounds", summary: "Reproduce edge" });
  h.supervisor.contribute(cap, { capability: cap, key: "boundary", summary: "Exclusive comparison is wrong", evidence: ["range.mjs:2"] });
  h.restart();
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).phase, "working");
  assert.equal(h.store.run(run.id).result, null);
  h.runtime.finish(a.sessionId!, success);
  await h.supervisor.tick(); await h.supervisor.tick();
  const verifier = h.store.attempts(run.id).at(-1)!;
  h.runtime.finish(verifier.sessionId!, success);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.equal(h.store.run(run.id).candidateAttemptId, a.id);
});

test("real worker MCP exposes capability-scoped atomic work and validated contributions", async (t) => {
  const h = harness();
  const http = await listenMcp(h.supervisor, "test-control", 0);
  const client = new Client({ name: "contributor", version: "1" });
  t.after(async () => { await client.close(); await http.close(); h.cleanup(); });
  const run = await h.start({ execution: "peers", maxAgents: 1, collaboration: structured() });
  await h.supervisor.tick();
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/worker-mcp`)));
  const capability = h.supervisor.capability(h.store.attempts(run.id)[0]!);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  assert.equal((await call("work_claim", { capability: "forged" })).isError, true);
  assert.notEqual((await call("work_claim", { capability })).isError, true);
  assert.equal((await call("contribution_publish", { capability, key: "a", summary: "partial", evidence: ["a:1"] })).isError, true);
  assert.notEqual((await call("contribution_publish", { capability, key: "a", summary: "partial", evidence: ["a:1"],
    recordJson: '{"key":"a","value":1}' })).isError, true);
  assert.equal(h.store.contributions(run.id).length, 1);
  assert.equal(h.store.run(run.id).status, "running");
});

test("contract admission rejects incompatible modes, duplicate keys and invalid schemas", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  await assert.rejects(h.start({ collaboration: {} }), /requires execution/);
  await assert.rejects(h.start({ execution: "peers", mode: "code", collaboration: structured() }), /read-only/);
  await assert.rejects(h.start({ execution: "peers", collaboration: structured(["a", "a"]) }), /unique/);
  await assert.rejects(h.start({ execution: "peers", collaboration: { structured: {
    ...structured().structured, recordSchema: { type: "nonsense" },
  } } }), /schema is invalid/);
});
