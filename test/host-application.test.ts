import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, readFile, unlink, symlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { harness, plan, success } from "./helpers.js";
import { GitWorkspaces } from "../src/workspaces.js";
import { Supervisor } from "../src/supervisor.js";
import type { HostAdapter } from "../src/host-adapter.js";

const exec = promisify(execFile);
async function setup(autoApply = false) {
  const adapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, _text, beforeSend) { beforeSend(); return "delivered"; },
  };
  const h = harness(9, adapter);
  const git = async (...args: string[]) => (await exec("git", ["--no-pager", ...args], { cwd: h.repo })).stdout.trim();
  await git("init");
  await writeFile(join(h.repo, "source.txt"), "base\n");
  await git("add", "source.txt");
  await git("-c", "user.name=Swarm Test", "-c", "user.email=swarm@example.invalid", "commit", "-m", "Fixture");
  const workspaces = new GitWorkspaces(h.config.dataDir);
  const supervisor = new Supervisor(h.store, h.config, h.runtime, workspaces, "test-secret", Date.now, adapter);
  const binding = await supervisor.bridge.register({
    instanceId: "editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const run = await supervisor.start({ repository: h.repo, idempotencyKey: "application", mode: "code",
    goal: "Change source", acceptance: ["Prove changed content"], execution: "host", hostBindingId: binding.id,
    host: { plan: plan(), autoApply } });
  await supervisor.tick();
  const attempt = h.store.attempts(run.id)[0]!;
  await writeFile(join(attempt.workspace!, "source.txt"), "accepted\n");
  await writeFile(join(attempt.workspace!, "new.txt"), "new\n");
  const capability = supervisor.capability(attempt);
  supervisor.hostUpdates(capability);
  supervisor.hostAcknowledge(capability, 0);
  h.runtime.finish(attempt.sessionId!, success);
  await supervisor.tick();
  const candidate = h.store.hostCandidates(run.id)[0]!;
  assert.ok(candidate);
  const review = { runId: run.id, bindingId: binding.id, candidateId: candidate.id, patchHash: candidate.patchHash,
    decision: "accepted", evidence: ["Independent content checks"], feedback: "All criteria verified" };
  const apply = () => supervisor.hostApply(run.id, binding.id, candidate.id, candidate.patchHash);
  return { h, git, workspaces, supervisor, binding, run: h.store.run(run.id), candidate, review, apply };
}

test("accepted candidate applies exactly once, stages only its patch, and preserves HEAD", async (t) => {
  const f = await setup(); t.after(() => f.h.cleanup());
  const { h, supervisor, candidate, run, git } = f;
  await assert.rejects(f.apply(), /accepted candidate/);
  assert.equal(await readFile(join(h.repo, "source.txt"), "utf8"), "base\n");
  await supervisor.hostReview(f.review);
  assert.equal(await readFile(join(h.repo, "source.txt"), "utf8"), "base\n");
  await f.apply();
  await f.apply();
  assert.equal(await readFile(join(h.repo, "source.txt"), "utf8"), "accepted\n");
  assert.equal(await readFile(join(h.repo, "new.txt"), "utf8"), "new\n");
  assert.equal(await git("rev-parse", "HEAD"), run.baseCommit);
  assert.equal(await git("write-tree"), candidate.tree);
  assert.equal(await git("diff", "--name-only"), "");
  assert.equal(h.store.hostCandidate(candidate.id).application, "applied");
  // Simulate process loss after mutation but before the database receipt was saved.
  const accepted = h.store.hostCandidate(candidate.id);
  accepted.application = "applying";
  h.store.save("host_candidates", accepted);
  await supervisor.tick();
  assert.equal(h.store.hostCandidate(candidate.id).application, "applied");
});

test("dirty destination is never overwritten; failed auto-application is explicit and not silently retried", async (t) => {
  const f = await setup(true); t.after(() => f.h.cleanup());
  await writeFile(join(f.h.repo, "unrelated.txt"), "user work\n");
  await assert.rejects(f.supervisor.hostReview(f.review), /local changes/);
  assert.equal(f.h.store.run(f.run.id).status, "succeeded");
  assert.equal(f.h.store.hostCandidate(f.candidate.id).application, "failed");
  assert.equal(await readFile(join(f.h.repo, "source.txt"), "utf8"), "base\n");
  assert.equal(await readFile(join(f.h.repo, "unrelated.txt"), "utf8"), "user work\n");
  await f.supervisor.tick();
  assert.equal(f.h.store.hostCandidate(f.candidate.id).application, "failed");
  await unlink(join(f.h.repo, "unrelated.txt"));
  await f.apply();
  assert.equal(f.h.store.hostCandidate(f.candidate.id).application, "applied");
});

test("changed candidate tree or patch cannot be accepted/applied", async (t) => {
  const f = await setup(); t.after(() => f.h.cleanup());
  await writeFile(join(f.run.integrationPath!, "source.txt"), "tampered\n");
  await assert.rejects(f.supervisor.hostReview(f.review), /workspace changed/);
  assert.equal(f.h.store.hostCandidate(f.candidate.id).decision, "pending");
  await writeFile(join(f.run.integrationPath!, "source.txt"), "accepted\n");
  await f.supervisor.hostReview(f.review);
  await writeFile(f.candidate.patchPath!, "not the accepted patch\n");
  await assert.rejects(f.apply(), /patch changed/);
  assert.equal(await readFile(join(f.h.repo, "source.txt"), "utf8"), "base\n");
});

test("destination HEAD movement refuses even an otherwise applicable patch", async (t) => {
  const f = await setup(); t.after(() => f.h.cleanup());
  await f.supervisor.hostReview(f.review);
  await f.git("-c", "user.name=Swarm Test", "-c", "user.email=swarm@example.invalid", "commit", "--allow-empty", "-m", "Moved");
  await assert.rejects(f.apply(), /HEAD changed/);
  assert.equal(await readFile(join(f.h.repo, "source.txt"), "utf8"), "base\n");
});

test("rejected candidate is a fix-forward baseline and host autoApply applies only the repaired snapshot", async (t) => {
  const f = await setup(true); t.after(() => f.h.cleanup());
  await f.supervisor.hostReview({ ...f.review, decision: "rejected", feedback: "Also fix the new file" });
  await f.supervisor.tick();
  const attempt = f.h.store.attempts(f.run.id).at(-1)!;
  assert.equal(await readFile(join(attempt.workspace!, "source.txt"), "utf8"), "accepted\n");
  await writeFile(join(attempt.workspace!, "new.txt"), "repaired\n");
  const capability = f.supervisor.capability(attempt);
  f.supervisor.hostUpdates(capability);
  f.supervisor.hostAcknowledge(capability, 0);
  f.h.runtime.finish(attempt.sessionId!, success);
  await f.supervisor.tick();
  const repaired = f.h.store.hostCandidates(f.run.id).at(-1)!;
  await f.supervisor.hostReview({ ...f.review, candidateId: repaired.id, patchHash: repaired.patchHash });
  assert.equal(await readFile(join(f.h.repo, "source.txt"), "utf8"), "accepted\n");
  assert.equal(await readFile(join(f.h.repo, "new.txt"), "utf8"), "repaired\n");
  assert.equal(f.h.store.hostCandidate(repaired.id).application, "applied");
  assert.equal(f.h.store.hostCandidate(f.candidate.id).decision, "rejected");
});

test("accepted symlink additions are refused by automatic application", async (t) => {
  const f = await setup(); t.after(() => f.h.cleanup());
  await symlink("/tmp", join(f.run.integrationPath!, "outside"));
  const id = randomUUID();
  const snapshot = await f.workspaces.candidate(f.run, id);
  const candidate = { ...f.candidate, ...snapshot, id, decision: "accepted" as const };
  await assert.rejects(f.workspaces.applyAccepted(f.run, candidate), /symlink\/submodule/);
  assert.equal(await f.git("status", "--porcelain"), "");
});
