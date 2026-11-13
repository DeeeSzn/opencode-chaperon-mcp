import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harness, plan, success, checkpoint } from "./helpers.js";
import type { HostAdapter } from "../src/host-adapter.js";

async function fixture(visibleWorkers = false) {
  const callbacks: string[] = [];
  const adapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, text, before) { before(); callbacks.push(text); return "delivered"; },
  };
  const h = harness(9, adapter);
  const binding = await h.supervisor.bridge.register({
    instanceId: "editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const run = await h.start({ execution: "host", hostBindingId: binding.id, host: { plan: plan(), visibleWorkers } });
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  const capability = h.supervisor.capability(attempt);
  const ack = () => {
    const updates = h.supervisor.hostUpdates(capability);
    h.supervisor.hostAcknowledge(capability, updates.revision);
    return updates;
  };
  ack();
  const ask = (key = "size", waitSeconds = 300) => h.supervisor.hostQuestion({
    capability, key, text: "Should size zero throw?", checkpoint, waitSeconds,
  });
  const reply = (questionId: string, expectedRevision = h.store.run(run.id).hostRevision ?? 0) =>
    h.supervisor.hostReply({ runId: run.id, bindingId: binding.id, questionId, expectedRevision, text: "Throw RangeError" });
  const idle = () => Object.assign(h.runtime.session(attempt.sessionId!), { state: "idle", finalText: "Waiting for host" });
  return { h, run, binding, attempt, capability, ack, ask, reply, idle, callbacks };
}

test("question wakes host before completion and continues same session/workspace without a retry across restart", async (t) => {
  const f = await fixture(); const { h, run, attempt } = f; t.after(() => h.cleanup());
  writeFileSync(join(attempt.workspace!, "partial.txt"), "preserve partial work");
  const question = f.ask();
  assert.equal(f.ask().id, question.id);
  assert.throws(() => h.supervisor.submit(f.capability, "result", success), /Outstanding host question/);
  await h.supervisor.bridge.tick();
  assert.equal(f.callbacks.length, 1);
  assert.match(f.callbacks[0]!, /host_reply/);
  assert.equal(h.runtime.session(attempt.sessionId!).state, "busy");
  f.idle(); await h.supervisor.tick();
  assert.equal(h.store.attempt(attempt.id).status, "awaiting_host");
  assert.equal(h.store.task(attempt.taskId).status, "running");
  h.restart();
  h.advance(h.config.leaseMs + 1);
  const answered = await f.reply(question.id);
  assert.equal(answered.state, "answered");
  assert.equal((await f.reply(question.id, 0)).id, question.id);
  await h.supervisor.tick();
  assert.equal(h.runtime.sessions.size, 1);
  assert.deepEqual(h.runtime.dispatches, [attempt.sessionId, attempt.sessionId]);
  assert.equal(h.store.task(attempt.taskId).attemptCount, 1);
  assert.equal(h.store.attempt(attempt.id).deadline, attempt.deadline);
  assert.equal(h.store.run(run.id).deadline, run.deadline);
  assert.equal(readFileSync(join(attempt.workspace!, "partial.txt"), "utf8"), "preserve partial work");
  assert.match(h.runtime.session(attempt.sessionId!).prompt, /Throw RangeError/);
  assert.throws(() => h.supervisor.hostAcknowledge(f.capability, 1), /Read/);
  const updates = f.ack();
  assert.equal(updates.questions[0]?.answer, "Throw RangeError");
  assert.equal(h.store.hostQuestion(question.id).state, "acknowledged");
  h.runtime.finish(attempt.sessionId!, success); await h.supervisor.tick();
  const candidate = h.store.hostCandidates(run.id)[0]!;
  await h.supervisor.hostReview({ runId: run.id, bindingId: f.binding.id, candidateId: candidate.id,
    patchHash: candidate.patchHash, decision: "accepted", evidence: ["Independent fixture validation"], feedback: "Checked" });
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.equal(h.store.attempts(run.id).length, 1);
});

test("reply before initial turn ends waits for idle; cooperative acknowledgement needs no extra dispatch", async (t) => {
  const f = await fixture(); t.after(() => f.h.cleanup());
  const q = f.ask(); await f.reply(q.id); await f.h.supervisor.tick();
  assert.equal(f.h.runtime.dispatches.length, 1);
  f.ack();
  f.h.runtime.finish(f.attempt.sessionId!, success); await f.h.supervisor.tick();
  assert.equal(f.h.store.run(f.run.id).phase, "reviewing");
  assert.equal(f.h.runtime.dispatches.length, 1);
});

test("repeated questions do not consume coding retries or reset cumulative usage", async (t) => {
  const f = await fixture(); const { h } = f; t.after(() => h.cleanup());
  for (let i = 0; i < 4; i++) {
    const q = f.ask(`question-${i}`); f.idle(); await h.supervisor.tick();
    await f.reply(q.id); await h.supervisor.tick(); f.ack();
    h.runtime.session(f.attempt.sessionId!).tokens += 100;
    await h.supervisor.tick();
  }
  assert.equal(h.store.attempts(f.run.id).length, 1);
  assert.equal(h.store.task(f.attempt.taskId).attemptCount, 1);
  assert.equal(h.store.attempt(f.attempt.id).tokens, 400);
  assert.equal(h.store.hostQuestions(f.run.id).filter((q) => q.state === "acknowledged").length, 4);
});

test("question keys, replies, binding and revisions reject conflicts without lost updates", async (t) => {
  const f = await fixture(); const { h } = f; t.after(() => h.cleanup());
  const q = f.ask();
  assert.throws(() => f.ask("second"), /outstanding/);
  assert.throws(() => h.supervisor.hostQuestion({
    capability: f.capability, key: "size", text: "changed", checkpoint,
  }), /different input/);
  await assert.rejects(f.reply(q.id, 1), /Stale/);
  assert.equal(h.store.hostQuestion(q.id).state, "pending");
  await assert.rejects(h.supervisor.hostReply({
    runId: f.run.id, bindingId: randomUUID(), questionId: q.id, expectedRevision: 0, text: "wrong",
  }));
  await f.reply(q.id);
  await assert.rejects(h.supervisor.hostReply({
    runId: f.run.id, bindingId: f.binding.id, questionId: q.id, expectedRevision: 0, text: "changed",
  }), /immutable/);
  assert.equal(h.store.hostDirections(f.run.id).length, 1);
});

test("unanswered question expires even with runtime unavailable and does not spend a retry", async (t) => {
  const f = await fixture(); const { h } = f; t.after(() => h.cleanup());
  const q = f.ask("timeout", 10); f.idle(); await h.supervisor.tick();
  h.advance(10001); h.runtime.healthy = false;
  await assert.rejects(h.supervisor.tick(), /Runtime unavailable/);
  assert.equal(h.store.hostQuestion(q.id).state, "expired");
  assert.equal(h.store.run(f.run.id).status, "blocked");
  assert.match(h.store.run(f.run.id).reason!, /question deadline/);
  await assert.rejects(f.reply(q.id), /expired|active/);
  assert.equal(h.store.task(f.attempt.taskId).attemptCount, 1);
});

for (const action of ["cancel", "pause", "interrupt", "revoke"] as const) {
  test(`${action} fences waiting questions and prevents automatic continuation`, async (t) => {
    const f = await fixture(); const { h } = f; t.after(() => h.cleanup());
    const q = f.ask(); f.idle(); await h.supervisor.tick();
    if (action === "interrupt") await h.supervisor.hostDirect({
      runId: f.run.id, bindingId: f.binding.id, key: "interrupt", expectedRevision: 0, text: "Stop old work", mode: "interrupt",
    });
    else if (action === "revoke") h.supervisor.bridge.revoke(f.binding.id);
    else await h.supervisor.control(f.run.id, action);
    await h.supervisor.tick();
    assert.equal(h.store.hostQuestion(q.id).state, "cancelled");
    await assert.rejects(f.reply(q.id));
    assert.equal(h.runtime.dispatches.filter((id) => id === f.attempt.sessionId).length, 1);
  });
}

for (const failure of ["before", "after"] as const) {
  test(`continuation ${failure}-admission failure is reconciled without replay after restart`, async (t) => {
    const f = await fixture(); const { h } = f; t.after(() => h.cleanup());
    const q = f.ask(); f.idle(); await h.supervisor.tick(); await f.reply(q.id);
    h.runtime.dispatchFailure = failure;
    await h.supervisor.tick();
    assert.equal(h.store.hostQuestion(q.id).continuation?.state, "uncertain");
    h.restart(); h.runtime.dispatchFailure = null;
    await h.supervisor.tick();
    assert.equal(h.runtime.dispatches.length, 2);
    if (failure === "before") {
      assert.equal(h.store.run(f.run.id).status, "blocked");
      assert.match(h.store.run(f.run.id).reason!, /admission unknown/);
    } else {
      assert.equal(h.store.hostQuestion(q.id).continuation?.state, "dispatched");
      f.ack(); h.runtime.finish(f.attempt.sessionId!, success); await h.supervisor.tick();
      assert.equal(h.store.run(f.run.id).phase, "reviewing");
    }
  });
}

test("original usage budget blocks a waiting answer instead of dispatching more work", async (t) => {
  const f = await fixture(); const { h } = f; t.after(() => h.cleanup());
  const q = f.ask(); f.idle(); await h.supervisor.tick(); await f.reply(q.id);
  h.runtime.session(f.attempt.sessionId!).tokens = f.run.input.maxTokens;
  await h.supervisor.tick();
  assert.equal(h.store.run(f.run.id).status, "blocked");
  assert.match(h.store.run(f.run.id).reason!, /usage budget/);
  assert.equal(h.runtime.dispatches.length, 1);
});

test("ten-question limit is exact and rejected callback admission rolls back the question/checkpoint", async (t) => {
  const f = await fixture(); const { h } = f; t.after(() => h.cleanup());
  for (let i = 0; i < 10; i++) {
    const q = f.ask(`question-${i}`); await f.reply(q.id); f.ack();
  }
  assert.throws(() => f.ask("eleventh"), /limit of ten/);
  assert.equal(h.store.hostQuestions(f.run.id).length, 10);
  assert.equal(h.store.hostDeliveries(f.binding.id).length, 10);
  const other = await fixture(); t.after(() => other.h.cleanup());
  for (let i = 0; i < 10; i++) other.h.supervisor.notifyHost(other.capability, `note-${i}`);
  assert.throws(() => other.ask(), /ten progress callbacks/);
  assert.equal(other.h.store.hostQuestions(other.run.id).length, 0);
  assert.equal(other.h.store.attempt(other.attempt.id).hostQuestionId, undefined);
  assert.equal(other.h.store.task(other.attempt.taskId).checkpoint, null);
});

test("waiting session remains claimable for a visible terminal without a second coding session", async (t) => {
  const f = await fixture(true); t.after(() => f.h.cleanup());
  f.ask(); f.idle(); await f.h.supervisor.tick();
  const claim = f.h.supervisor.claimHostTerminal(f.binding.id);
  assert.equal(claim?.sessionId, f.attempt.sessionId);
  assert.equal(f.h.runtime.sessions.size, 1);
});

test("answered question cannot be acknowledged after its wait deadline", async (t) => {
  const f = await fixture(); t.after(() => f.h.cleanup());
  const q = f.ask("short", 10); await f.reply(q.id);
  f.h.advance(10001);
  f.h.supervisor.hostUpdates(f.capability);
  assert.throws(() => f.h.supervisor.hostAcknowledge(f.capability, 1), /question deadline/);
  assert.equal(f.h.store.hostQuestion(q.id).state, "answered");
  await f.h.supervisor.tick();
  assert.equal(f.h.store.hostQuestion(q.id).state, "expired");
});

test("persisted pre-send continuation intent without admission is never replayed", async (t) => {
  const f = await fixture(); const { h } = f; t.after(() => h.cleanup());
  const q = f.ask(); f.idle(); await h.supervisor.tick(); await f.reply(q.id);
  const pending = h.store.hostQuestion(q.id);
  pending.continuation = { token: randomUUID(), state: "dispatching" };
  h.store.save("host_questions", pending);
  h.restart(); await h.supervisor.tick();
  assert.equal(h.store.run(f.run.id).status, "blocked");
  assert.equal(h.runtime.dispatches.length, 1);
});
