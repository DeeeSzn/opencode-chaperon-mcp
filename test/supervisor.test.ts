import { test } from "node:test";
import assert from "node:assert/strict";
import { harness, plan, success, checkpoint } from "./helpers.js";
import { validatePlan } from "../src/domain.js";
import type { Attempt } from "../src/domain.js";

function session(attempt: Attempt): string {
  assert.ok(attempt.sessionId);
  return attempt.sessionId;
}

test("durable acceptance is idempotent and survives database reopen", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const first = await h.start();
  h.restart();
  assert.equal((await h.start()).id, first.id);
  await assert.rejects(h.start({ goal: "Different goal" }), /Idempotency/);
  assert.equal(h.store.runs().length, 1);
});

test("validates dependency graph including unknown references, duplicates and cycles", () => {
  const input = plan(2);
  input.tasks[0]!.dependsOn = ["task-1"];
  input.tasks[1]!.dependsOn = ["task-0"];
  assert.throws(() => validatePlan(input), /cycle/);
  input.tasks[1]!.dependsOn = ["missing"];
  assert.throws(() => validatePlan(input), /Unknown/);
  input.tasks[1]!.key = "task-0";
  assert.throws(() => validatePlan(input), /duplicate/);
});

test("invalid outputs are not guessed or loosened; bounded retries include corrective feedback", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const first = h.store.attempts(run.id)[0]!;
  delete first.outputContract;
  h.store.save("attempts", first);
  const invalid = { tasks: [{ key: "one", title: "Inspect", instructions: "Inspect", acceptance: ["Prove"], tier: "economy" }] };
  h.runtime.finish(session(first), invalid);
  await h.supervisor.tick();
  const second = h.store.attempts(run.id).at(-1)!;
  assert.notEqual(first.id, second.id);
  assert.match(second.prompt, /Previous attempt failed[\s\S]*dependsOn/);
  assert.equal(h.store.tasks(run.id).length, 1);
  h.runtime.finish(session(second), plan());
  await h.supervisor.tick();
  const worker = h.store.attempts(run.id).at(-1)!;
  delete worker.outputContract;
  h.store.save("attempts", worker);
  h.runtime.finish(session(worker), { ...success, $schema: "https://json-schema.org/draft/2020-12/schema" });
  await h.supervisor.tick();
  const replacement = h.store.attempts(run.id).at(-1)!;
  delete replacement.outputContract;
  h.store.save("attempts", replacement);
  assert.match(replacement.prompt, /Previous attempt failed[\s\S]*unrecognized_keys/);
  assert.equal(h.store.task(worker.taskId).status, "running");
  h.runtime.finish(session(replacement), { ...success, outcome: "completed" });
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.equal(h.store.attempts(run.id).filter((a) => a.taskId === worker.taskId).length, 2);
});

test("accepted submissions survive restart, wait for idle, and still enforce verifier evidence", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const commander = h.store.attempts(run.id)[0]!;
  h.supervisor.submit(h.supervisor.capability(commander), "plan", plan());
  h.restart();
  await h.supervisor.tick();
  assert.equal(h.store.task(commander.taskId).status, "running");
  h.runtime.session(session(commander)).state = "idle";
  await h.supervisor.tick();
  const worker = h.store.attempts(run.id).at(-1)!;
  assert.equal(h.store.task(worker.taskId).role, "worker");
  const token = h.supervisor.capability(worker);
  assert.throws(() => h.supervisor.submit(token, "result", { ...success, outcome: "completed" }), /Invalid/);
  assert.equal(h.store.attempt(worker.id).submission, undefined);
  h.supervisor.submit(token, "result", success);
  h.runtime.session(session(worker)).state = "idle";
  await h.supervisor.tick();
  const verifier = h.store.attempts(run.id).at(-1)!;
  assert.throws(() => h.supervisor.submit(h.supervisor.capability(verifier), "result", { ...success, evidence: [] }), /evidence/);
  h.supervisor.submit(h.supervisor.capability(verifier), "result", success);
  h.runtime.session(session(verifier)).state = "idle";
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
});

test("submitted answers cannot bypass reported usage budgets", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ maxTokens: 10 });
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  h.supervisor.submit(h.supervisor.capability(attempt), "plan", plan());
  Object.assign(h.runtime.session(session(attempt)), { state: "idle", tokens: 11 });
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.match(h.store.run(run.id).reason!, /budget/);
  assert.equal(h.store.tasks(run.id).length, 1);
});

test("new attempts require validated submissions, preserve correction metrics, and give retry guidance", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const first = h.store.attempts(run.id)[0]!;
  Object.assign(h.runtime.session(session(first)), {
    state: "idle", finalText: JSON.stringify(plan()), toolCalls: 4, toolErrors: 2, submissionErrors: 1,
  });
  await h.supervisor.tick();
  assert.equal(h.store.attempt(first.id).status, "failed");
  assert.equal(h.store.attempt(first.id).toolErrors, 2);
  assert.equal(h.store.attempt(first.id).submissionErrors, 1);
  const replacement = h.store.attempts(run.id).at(-1)!;
  assert.match(replacement.prompt, /Previous attempt failed.*Missing validated output/);
  assert.match(replacement.prompt, /plan_submit/);
  assert.equal(h.store.tasks(run.id).length, 1);
  h.runtime.finish(session(replacement), plan());
  await h.supervisor.tick();
  assert.equal(h.store.task(replacement.taskId).status, "succeeded");
});

test("runs nine workers without exceeding cap, shares memory, then independently verifies", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ maxAgents: 9 });
  await h.supervisor.tick();
  const commander = h.store.attempts(run.id)[0]!;
  h.runtime.finish(session(commander), plan(12));
  await h.supervisor.tick();
  assert.equal(h.supervisor.status(run.id).activeAgents, 9);
  const workers = h.store.attempts(run.id).filter((a) => a.status === "running");
  h.supervisor.publish(h.supervisor.capability(workers[0]!), {
    title: "Shared insight", summary: "Use the existing helper", evidence: ["src/helper.ts"], kind: "observation",
  });
  assert.equal(h.supervisor.workerMemory(h.supervisor.capability(workers[1]!), "existing").length, 1);
  assert.throws(() => h.supervisor.publish(h.supervisor.capability(workers[0]!), {
    title: "Claim", summary: "Not independent", evidence: [], kind: "verified",
  }), /independent/);
  for (const worker of workers) h.runtime.finish(session(worker), success);
  await h.supervisor.tick();
  assert.ok(h.supervisor.status(run.id).activeAgents <= 9);
  for (const worker of h.store.attempts(run.id).filter((a) => a.status === "running")) {
    h.runtime.finish(session(worker), success);
  }
  await h.supervisor.tick();
  const verifier = h.store.attempts(run.id).find((a) => h.store.task(a.taskId).role === "verifier")!;
  assert.ok(verifier);
  assert.notEqual(h.store.run(run.id).status, "succeeded");
  h.runtime.finish(session(verifier), success);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.equal(h.store.facts(run.id).at(-1)?.kind, "verified");
});

test("six-agent per-run caps share a nine-agent global ceiling across runs", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const first = await h.start({ maxAgents: 6 });
  const second = await h.start({ idempotencyKey: "other-run", maxAgents: 6 });
  await h.supervisor.tick();
  for (const attempt of h.store.attempts()) h.runtime.finish(session(attempt), plan(12));
  await h.supervisor.tick();
  assert.equal(h.supervisor.status(first.id).activeAgents, 6);
  assert.equal(h.supervisor.status(second.id).activeAgents, 3);
  assert.equal(h.store.attempts().filter((a) => a.status === "running").length, 9);
});

test("plan tier selection and bounded failed-worker escalation use configured models", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.config.models.worker = { providerID: "test", modelID: "economy" };
  h.config.models.strong = { providerID: "test", modelID: "strong" };
  const run = await h.start();
  await h.supervisor.tick();
  const input = plan(2);
  input.tasks[0]!.tier = "strong";
  h.runtime.finish(session(h.store.attempts(run.id)[0]!), input);
  await h.supervisor.tick();
  const workers = h.store.attempts(run.id).filter((a) => a.status === "running");
  assert.equal(workers[0]!.model.modelID, "strong");
  assert.equal(workers[1]!.model.modelID, "economy");
  h.runtime.finish(session(workers[1]!), { ...success, outcome: "failure", summary: "Need stronger reasoning" });
  await h.supervisor.tick();
  assert.equal(h.store.attempts(run.id).at(-1)?.model.modelID, "strong");
});

test("cancellation during failed patch capture retains cancellation fencing", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  h.runtime.finish(session(attempt), plan());
  let release!: () => void;
  let entered!: () => void;
  const capturing = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  h.workspaces.capture = async () => {
    entered();
    await pending;
    throw new Error("Capture failed after cancellation");
  };
  const ticking = h.supervisor.tick();
  await capturing;
  await h.supervisor.control(run.id, "cancel");
  release();
  await ticking;
  assert.equal(h.store.attempt(attempt.id).stopAction, "cancel");
  await h.supervisor.tick();
  assert.equal(h.store.attempt(attempt.id).status, "cancelled");
  assert.equal(h.store.run(run.id).status, "cancelled");
  assert.equal(h.runtime.dispatches.length, 1);
});

test("restart adopts a running session and retains checkpoints without duplicate dispatch", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  h.supervisor.checkpoint(h.supervisor.capability(attempt), checkpoint);
  h.restart();
  await h.supervisor.tick();
  assert.equal(h.runtime.dispatches.length, 1);
  assert.deepEqual(h.store.task(attempt.taskId).checkpoint, checkpoint);
  h.runtime.finish(session(attempt), plan());
  await h.supervisor.tick();
  assert.equal(h.store.task(attempt.taskId).status, "succeeded");
});

test("ambiguous dispatch is reconciled if admitted and never blindly replayed", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.runtime.dispatchFailure = "after";
  const run = await h.start();
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  assert.equal(attempt.status, "dispatching");
  h.runtime.dispatchFailure = null;
  h.restart();
  await h.supervisor.tick();
  assert.equal(h.runtime.dispatches.length, 1);
  assert.equal(h.store.attempt(attempt.id).status, "running");
});

test("unknown dispatch requires explicit acknowledgment before retry", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.runtime.dispatchFailure = "before";
  const run = await h.start();
  await h.supervisor.tick();
  await h.supervisor.tick();
  h.advance(2000);
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.equal(h.runtime.dispatches.length, 1);
  await assert.rejects(h.supervisor.control(run.id, "resume"), /retry/);
  h.runtime.dispatchFailure = null;
  await h.supervisor.control(run.id, "retry");
  await h.supervisor.tick();
  assert.equal(h.runtime.dispatches.length, 2);
});

test("MCP preflight failure blocks before dispatch intent and never reports uncertain admission", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.runtime.preflightFailure = true;
  const run = await h.start();
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.equal(h.runtime.dispatches.length, 0);
  assert.equal(h.store.attempts(run.id)[0]!.dispatchAt, null);
  assert.match(h.store.run(run.id).reason!, /Preparation failed.*GET \/mcp/);
  const events = h.store.events(run.id);
  assert.ok(events.some((e) => e.type === "dispatch.preflight_failed"));
  assert.ok(!events.some((e) => e.type === "dispatch.uncertain"));
});

test("cancellation during MCP preflight prevents prompt submission", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  h.runtime.preflight = async () => { entered(); await pending; };
  const run = await h.start();
  const ticking = h.supervisor.tick();
  await ready;
  await h.supervisor.control(run.id, "cancel");
  release();
  await ticking;
  await h.supervisor.tick();
  assert.equal(h.runtime.dispatches.length, 0);
  assert.equal(h.store.attempts(run.id)[0]!.status, "cancelled");
});

test("interrupted session recovers from checkpoint and fences the old capability", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const old = h.store.attempts(run.id)[0]!;
  const token = h.supervisor.capability(old);
  h.supervisor.checkpoint(token, checkpoint);
  h.runtime.session(session(old)).state = "idle";
  await h.supervisor.tick();
  h.advance(2000);
  await h.supervisor.tick();
  const attempts = h.store.attempts(run.id);
  assert.equal(attempts.length, 2);
  assert.throws(() => h.supervisor.checkpoint(token, checkpoint), /fenced/);
  assert.match(attempts[1]!.prompt, /Partial progress/);
  assert.equal(attempts[1]!.generation, 2);
});

test("pause and cancel fence writes immediately, stop sessions, and prevent new work", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const a = h.store.attempts(run.id)[0]!;
  await h.supervisor.control(run.id, "pause");
  assert.throws(() => h.supervisor.checkpoint(h.supervisor.capability(a), checkpoint), /fenced/);
  await assert.rejects(h.supervisor.control(run.id, "resume"), /stop/);
  await h.supervisor.tick();
  await h.supervisor.tick();
  await h.supervisor.control(run.id, "resume");
  await h.supervisor.tick();
  assert.equal(h.runtime.dispatches.length, 2);
  await h.supervisor.control(run.id, "cancel");
  await h.supervisor.tick();
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "cancelled");
  assert.equal(h.supervisor.status(run.id).activeAgents, 0);
});

test("persistent deadline expires even if the OpenCode server is down", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ minutes: 1 });
  await h.supervisor.tick();
  h.advance(61000);
  h.runtime.healthy = false;
  await assert.rejects(h.supervisor.tick(), /unavailable/);
  assert.equal(h.store.run(run.id).status, "failed");
  h.runtime.healthy = true;
  await h.supervisor.tick();
  await h.supervisor.tick();
  assert.equal(h.supervisor.status(run.id).activeAgents, 0);
});

test("reported budgets stop work before accepting a final result", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start({ maxTokens: 10 });
  await h.supervisor.tick();
  const a = h.store.attempts(run.id)[0]!;
  h.runtime.session(session(a)).tokens = 11;
  h.runtime.finish(session(a), plan());
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.match(h.store.run(run.id).reason!, /budget/);
  assert.equal(h.store.tasks(run.id).length, 1);
});

test("permission waits are surfaced rather than auto-approved", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  h.runtime.session(session(h.store.attempts(run.id)[0]!)).state = "blocked";
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.match(h.store.run(run.id).reason!, /permission/);
});

test("non-retryable provider errors block immediately without consuming replacement attempts", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  Object.assign(h.runtime.session(session(attempt)), {
    state: "idle", admitted: true, error: "OpenCode assistant error HTTP 402: insufficient provider credits",
    retryable: false,
  });
  await h.supervisor.tick();
  assert.equal(h.store.run(run.id).status, "blocked");
  assert.match(h.store.run(run.id).reason!, /HTTP 402/);
  assert.equal(h.store.attempts(run.id).length, 1);
});

test("aborting failure remains durably fenced across restart", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const a = h.store.attempts(run.id)[0]!;
  h.runtime.session(session(a)).state = "idle";
  await h.supervisor.tick();
  h.advance(2000);
  h.runtime.abortFailure = true;
  await assert.rejects(h.supervisor.tick(), /Abort/);
  assert.equal(h.store.attempt(a.id).status, "stopping");
  assert.throws(() => h.supervisor.checkpoint(h.supervisor.capability(a), checkpoint), /fenced/);
  h.restart();
  h.runtime.abortFailure = false;
  await h.supervisor.tick();
  assert.equal(h.store.attempt(a.id).status, "failed");
  assert.equal(h.runtime.dispatches.length, 2);
});

test("MCP admission and cancellation do not wait for a slow runtime inspection", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const run = await h.start();
  await h.supervisor.tick();
  const a = h.store.attempts(run.id)[0]!;
  const inspect = h.runtime.inspect.bind(h.runtime);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  h.runtime.inspect = async (workspace, id) => {
    entered();
    await gate;
    return inspect(workspace, id);
  };
  const tick = h.supervisor.tick();
  await waiting;
  try {
    const newRun = await h.start({ idempotencyKey: "second-run" });
    assert.notEqual(newRun.id, run.id);
    await h.supervisor.control(run.id, "cancel");
    assert.equal(h.store.run(run.id).status, "cancelled");
    assert.throws(() => h.supervisor.checkpoint(h.supervisor.capability(a), checkpoint), /fenced/);
  } finally { release(); }
  await tick;
  assert.equal(h.store.run(run.id).status, "cancelled");
  assert.notEqual(h.store.attempt(a.id).status, "running");
});
