import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { prepareFixture, gradeFixture, summarizeLifecycle } from "../src/benchmark.js";
import { paginationReference, researchReference } from "../src/benchmark-fixtures.js";
import { harness } from "./helpers.js";

test("cross-module pagination oracle rejects broken pipeline and accepts reference fix", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const fixture = await prepareFixture(h.repo, "cursor-pagination");
  const broken = await gradeFixture(fixture.base, fixture.oracle, fixture.commit, "cursor-pagination");
  assert.equal(broken.correct, false);
  assert.equal(broken.total, 14);
  for (const [file, content] of Object.entries(paginationReference)) await writeFile(join(fixture.base, file), content);
  const fixed = await gradeFixture(fixture.base, fixture.oracle, fixture.commit, "cursor-pagination");
  assert.equal(fixed.correct, true, JSON.stringify(fixed));
});

test("lifecycle metrics distinguish overlapping workers, retries, and unsettled attempts", () => {
  const lifecycle = summarizeLifecycle([
    { type: "attempt.created", at: 10, data: { attemptId: "a", role: "worker" } },
    { type: "attempt.created", at: 20, data: { attemptId: "b", role: "worker" } },
    { type: "attempt.failed", at: 40, data: { attemptId: "a" } },
    { type: "attempt.created", at: 50, data: { attemptId: "c", role: "worker" } },
    { type: "attempt.succeeded", at: 60, data: { attemptId: "b" } },
  ]);
  assert.equal(lifecycle.peakAgents, 2);
  assert.deepEqual(lifecycle.unsettledAttempts, ["c"]);
  assert.deepEqual(lifecycle.durations.map((d) => d.elapsedMs), [30, 40]);
});

test("research oracle grades values and supporting citations separately and rejects edits", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const fixture = await prepareFixture(h.repo, "queue-research");
  const answer = join(h.root, "answer.json");
  const empty = await gradeFixture(fixture.base, fixture.oracle, fixture.commit, "queue-research");
  assert.equal(empty.correct, false);
  assert.equal(empty.total, 21);
  await writeFile(answer, JSON.stringify(researchReference));
  const correct = await gradeFixture(fixture.base, fixture.oracle, fixture.commit, "queue-research", answer);
  assert.equal(correct.correct, true, JSON.stringify(correct));
  const wrongValue = structuredClone(researchReference);
  wrongValue.answers[0]!.value = 9;
  await writeFile(answer, JSON.stringify(wrongValue));
  const wrong = await gradeFixture(fixture.base, fixture.oracle, fixture.commit, "queue-research", answer);
  assert.equal(wrong.passed, 20);
  assert.equal(wrong.correct, false);
  const badCitation = structuredClone(researchReference);
  badCitation.answers[0]!.evidence = ["scheduler.mjs:1-3"];
  await writeFile(answer, JSON.stringify(badCitation));
  const unsupported = await gradeFixture(fixture.base, fixture.oracle, fixture.commit, "queue-research", answer);
  assert.equal(unsupported.passed, 20);
  await writeFile(answer, JSON.stringify(researchReference));
  await writeFile(join(fixture.base, "config.mjs"), "// modified\n");
  assert.equal((await gradeFixture(fixture.base, fixture.oracle, fixture.commit, "queue-research", answer)).correct, false);
});
