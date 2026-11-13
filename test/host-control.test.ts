import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, plan, success } from "./helpers.js";
import type { Attempt } from "../src/domain.js";
import type { HostAdapter } from "../src/host-adapter.js";

function fixture() {
  const messages: string[] = [];
  const adapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, text, beforeSend) { beforeSend(); messages.push(text); return "delivered"; },
  };
  const h = harness(9, adapter);
  const register = () => h.supervisor.bridge.register({
    instanceId: "editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const start = async (options: Record<string, unknown> = {}) => {
    const binding = await register();
    const run = await h.start({ execution: "host", hostBindingId: binding.id,
      host: { plan: plan(), context: "Domain constraints", ...options } });
    await h.supervisor.tick();
    return { run, binding };
  };
  const acknowledge = (attempt: Attempt) => {
    const capability = h.supervisor.capability(attempt);
    const updates = h.supervisor.hostUpdates(capability);
    h.supervisor.hostAcknowledge(capability, updates.revision);
    return capability;
  };
  const complete = async () => {
    const attempt = h.store.attempts().at(-1)!;
    acknowledge(attempt);
    h.runtime.finish(attempt.sessionId!, success);
    await h.supervisor.tick();
    return h.store.hostCandidates(attempt.runId).at(-1)!;
  };
  return { h, start, register, acknowledge, complete, messages };
}

test("host plan skips commander/verifier; only exact independent host acceptance succeeds", async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const { run, binding } = await f.start();
  assert.deepEqual(h.store.tasks(run.id).map((task) => task.role), ["worker"]);
  const attempt = h.store.attempts(run.id)[0]!;
  assert.match(attempt.prompt, /Domain constraints/);
  assert.match(attempt.prompt, /host_updates/);
  assert.throws(() => h.supervisor.submit(h.supervisor.capability(attempt), "result", success), /host_updates/);
  const candidate = await f.complete();
  assert.equal(h.store.run(run.id).status, "running");
  assert.equal(h.store.run(run.id).phase, "reviewing");
  await h.supervisor.bridge.tick();
  await h.supervisor.bridge.tick();
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0]!, /Host review required/);
  h.restart();
  const review = { runId: run.id, bindingId: binding.id, candidateId: candidate.id, patchHash: candidate.patchHash,
    decision: "accepted", evidence: ["Independent tests passed"], feedback: "All acceptance criteria checked" };
  await assert.rejects(h.supervisor.hostReview({ ...review, patchHash: "wrong" }), /hash mismatch/);
  await h.supervisor.hostReview(review);
  await h.supervisor.hostReview(review);
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.deepEqual(h.store.run(run.id).result?.evidence, review.evidence);
  await assert.rejects(h.supervisor.hostReview({ ...review, feedback: "changed" }), /immutable/);
  assert.equal(h.store.attempts(run.id).length, 1);
});

test("host directions are versioned, idempotent and require read-before-ack across restart", async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const { run, binding } = await f.start();
  const attempt = h.store.attempts(run.id)[0]!;
  const capability = f.acknowledge(attempt);
  h.supervisor.submit(capability, "result", success);
  const input = { runId: run.id, bindingId: binding.id, key: "edge-case",
    expectedRevision: 0, text: "Validate empty input too" };
  const direction = await h.supervisor.hostDirect(input);
  assert.equal((await h.supervisor.hostDirect(input)).id, direction.id);
  assert.equal(h.store.attempt(attempt.id).submission, undefined);
  await assert.rejects(h.supervisor.hostDirect({ ...input, key: "stale" }), /Stale/);
  assert.throws(() => h.supervisor.hostAcknowledge(capability, 1), /Read/);
  assert.throws(() => h.supervisor.submit(capability, "result", success), /host_updates/);
  h.restart();
  const updates = h.supervisor.hostUpdates(capability);
  assert.equal(updates.revision, 1);
  assert.equal(updates.directions[0]?.text, input.text);
  h.supervisor.hostAcknowledge(capability, 1);
  const candidate = await f.complete();
  assert.equal(candidate.revision, 1);
});

test("interrupt fences old capabilities before restarting and retains checkpoint", async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const { run, binding } = await f.start();
  const original = h.store.attempts(run.id)[0]!;
  const capability = f.acknowledge(original);
  h.supervisor.checkpoint(capability, { summary: "Inspected input", completed: ["Read source"], next: ["Fix"], blockers: [] });
  await h.supervisor.hostDirect({ runId: run.id, bindingId: binding.id, expectedRevision: 0,
    key: "stop", text: "Use the corrected requirement", mode: "interrupt" });
  assert.equal(h.store.attempt(original.id).status, "stopping");
  assert.throws(() => h.supervisor.hostUpdates(capability), /active|running|stale|fenced/i);
  for (let i = 0; i < 3; i++) await h.supervisor.tick();
  const replacement = h.store.attempts(run.id).at(-1)!;
  assert.notEqual(replacement.id, original.id);
  assert.equal(h.store.attempt(original.id).status, "cancelled");
  assert.match(replacement.prompt, /Inspected input/);
  assert.equal(h.runtime.sessions.size, 2);
});

test("rejection starts a bounded repair DAG and cannot be changed or bypass its limit", async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const { run, binding } = await f.start({ maxRepairRounds: 1 });
  const first = await f.complete();
  const reject = { runId: run.id, bindingId: binding.id, candidateId: first.id, patchHash: first.patchHash,
    decision: "rejected", evidence: ["Independent empty-input test failed"], feedback: "Fix the empty input case",
    repairPlan: plan(2) };
  reject.repairPlan.tasks[1]!.dependsOn = ["task-0"];
  await h.supervisor.hostReview(reject);
  await h.supervisor.hostReview(reject);
  assert.equal(h.store.tasks(run.id).length, 3);
  await assert.rejects(h.supervisor.hostReview({ ...reject, repairPlan: plan(1) }), /immutable/);
  await h.supervisor.tick();
  assert.equal(h.store.attempts(run.id).length, 2);
  await f.complete();
  assert.equal(h.store.attempts(run.id).length, 3);
  const last = await f.complete();
  assert.equal(last.round, 1);
  await h.supervisor.hostReview({ ...reject, repairPlan: undefined, candidateId: last.id, patchHash: last.patchHash });
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.match(h.store.run(run.id).reason!, /repair-round limit/);
  await assert.rejects(h.supervisor.control(run.id, "resume"), /limit exhausted/);
  assert.equal(h.store.hostCandidates(run.id).length, 2);
});

test("revoked binding and cancellation during review validation cannot authorise acceptance", async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const { run, binding } = await f.start();
  const candidate = await f.complete();
  h.workspaces.validateCandidate = async () => { await h.supervisor.control(run.id, "cancel"); };
  const input = { runId: run.id, bindingId: binding.id, candidateId: candidate.id,
    patchHash: candidate.patchHash, decision: "accepted", evidence: ["Tests"], feedback: "Checked" };
  await assert.rejects(h.supervisor.hostReview(input), /changed during/);
  assert.equal(h.store.hostCandidate(candidate.id).decision, "pending");
  assert.equal(h.store.run(run.id).status, "cancelled");
  h.supervisor.bridge.revoke(binding.id);
  await assert.rejects(h.supervisor.hostReview(input), /revoked/);
});

test("terminal claims are scoped, at-most-once and do not imply TUI readiness", async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const { run, binding } = await f.start({ visibleWorkers: true });
  const other = await f.register();
  assert.equal(h.supervisor.claimHostTerminal(other.id), null);
  const pending = h.store.attempts(run.id)[0]!;
  pending.status = "preparing";
  h.store.save("attempts", pending);
  assert.equal(h.supervisor.claimHostTerminal(binding.id), null);
  pending.status = "running";
  h.store.save("attempts", pending);
  const claim = h.supervisor.claimHostTerminal(binding.id)!;
  assert.equal(claim.attemptId, h.store.attempts(run.id)[0]!.id);
  assert.equal(h.supervisor.claimHostTerminal(binding.id), null);
  assert.throws(() => h.supervisor.acknowledgeHostTerminal(other.id, claim.attemptId, claim.claim), /mismatch/);
  h.supervisor.acknowledgeHostTerminal(binding.id, claim.attemptId, claim.claim);
  h.supervisor.acknowledgeHostTerminal(binding.id, claim.attemptId, claim.claim);
  assert.equal(h.store.attempt(claim.attemptId).terminalState, "opened");
  assert.throws(() => h.supervisor.acknowledgeHostTerminal(binding.id, claim.attemptId, claim.claim, "failed"), /immutable/);
});

test("host input rejects missing plans, cycles and implicit application outside code mode", async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const binding = await f.register();
  await assert.rejects(h.start({ execution: "host", hostBindingId: binding.id }), /requires/);
  await assert.rejects(h.start({ host: { plan: plan() } }), /execution=host/);
  await assert.rejects(h.start({ execution: "host", hostBindingId: binding.id,
    host: { plan: plan(), autoApply: true } }), /code mode/);
  const cyclic = plan();
  cyclic.tasks[0]!.dependsOn = ["task-0"];
  await assert.rejects(h.start({ execution: "host", hostBindingId: binding.id, host: { plan: cyclic } }), /cycle/);
  assert.equal(h.store.runs().length, 0);
});

test("lost host authority blocks work; explicit rebind cancels old pending callbacks and restores review", async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const { run, binding } = await f.start();
  const candidate = await f.complete();
  const oldDelivery = h.supervisor.bridge.enqueue(binding.id, "pending-review", "review", run.id);
  h.supervisor.bridge.revoke(binding.id);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.equal(h.store.hostDeliveries(binding.id).find((d) => d.id === oldDelivery.id)?.state, "cancelled");
  const replacement = await f.register();
  assert.throws(() => h.supervisor.hostRebind(run.id, randomUUID(), replacement.id), /binding changed/);
  h.supervisor.hostRebind(run.id, binding.id, replacement.id);
  h.supervisor.hostRebind(run.id, binding.id, replacement.id);
  assert.equal(h.store.run(run.id).status, "blocked");
  await h.supervisor.control(run.id, "resume");
  await h.supervisor.bridge.tick();
  assert.ok(h.store.hostDeliveries(replacement.id).some((d) => d.kind === "review"));
  await h.supervisor.hostReview({ runId: run.id, bindingId: replacement.id, candidateId: candidate.id,
    patchHash: candidate.patchHash, decision: "accepted", evidence: ["Fresh host verification"], feedback: "Checked after rebind" });
  assert.equal(h.store.run(run.id).status, "succeeded");
});

for (const fail of [false, true]) test(`cancellation during ${fail ? "failed" : "successful"} snapshot publication is never resurrected`, async (t) => {
  const f = fixture(); t.after(() => f.h.cleanup());
  const { h } = f;
  const { run } = await f.start();
  const snapshot = h.workspaces.candidate.bind(h.workspaces);
  h.workspaces.candidate = async (value, id) => {
    await h.supervisor.control(run.id, "cancel");
    if (fail) throw new Error("Publication failed after cancellation");
    return snapshot(value, id);
  };
  await f.complete();
  assert.equal(h.store.run(run.id).status, "cancelled");
  assert.equal(h.store.hostCandidates(run.id).length, 0);
});
