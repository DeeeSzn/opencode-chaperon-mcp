import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import { z } from "zod";
import { activeAttempt, contributionSchema, workClaimSchema } from "./domain.js";
import type { AgentResult, Attempt, Contribution, Investigation, Run } from "./domain.js";
import type { Store } from "./store.js";

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
};
const ajv = new Ajv({ strict: true, allErrors: false, validateFormats: false });

export function validateCollaboration(run: Pick<Run, "input">): void {
  const options = run.input.collaboration;
  if (!options) return;
  if (run.input.execution !== "peers") throw new Error("Contribution collaboration requires execution=peers");
  if (!options.structured) return;
  if (run.input.mode !== "research") throw new Error("Structured assembly is read-only research; code requires an isolated candidate patch");
  const contract = options.structured;
  if (new Set(contract.keys).size !== contract.keys.length) throw new Error("Structured keys must be unique");
  if (JSON.stringify(contract.recordSchema).length > 12000) throw new Error("Record schema is too large");
  // Compile without remote schema loading; references must resolve locally.
  ajv.compile(contract.recordSchema);
}

export class Contributions {
  constructor(private readonly store: Store, private readonly now: () => number) {}

  private require(attempt: Attempt): Run {
    const run = this.store.run(attempt.runId);
    if (!run.input.collaboration || run.input.execution !== "peers") throw new Error("Run has no contribution workflow");
    if (run.phase !== "working" || this.store.task(attempt.taskId).role !== "worker") {
      throw new Error("Only working peers may claim or publish contributions");
    }
    return run;
  }

  active(run: Run): Contribution[] {
    const all = this.store.contributions(run.id);
    const superseded = new Set([...(run.rejectedContributions ?? []), ...all.flatMap((c) => c.supersedes)]);
    return all.filter((c) => !superseded.has(c.id));
  }

  coverage(run: Run) {
    const active = this.active(run);
    const keys = run.input.collaboration?.structured?.keys;
    const conflicts = [...new Set(active.map((c) => c.key))].filter((key) => {
      const versions = active.filter((c) => c.key === key);
      return new Set(versions.map((c) => canonical(c.record ?? { summary: c.summary, evidence: c.evidence }))).size > 1;
    });
    const completed = [...new Set(active.map((c) => c.key))].filter((key) => !conflicts.includes(key));
    return { total: keys?.length ?? null, completed, missing: keys?.filter((key) => !completed.includes(key) && !conflicts.includes(key)) ?? [],
      conflicts, contributions: active };
  }

  private live(item: Investigation): boolean {
    if (!item.owner || item.leaseUntil <= this.now()) return false;
    const attempt = this.store.attempt(item.owner);
    return activeAttempt.has(attempt.status) && attempt.status !== "stopping" &&
      attempt.deadline > this.now() && attempt.leaseUntil > this.now() &&
      this.store.task(attempt.taskId).attemptCount === attempt.generation;
  }

  claim(attempt: Attempt, input: unknown) {
    const run = this.require(attempt);
    const command = workClaimSchema.parse(input);
    return this.store.transaction(() => {
      const coverage = this.coverage(run);
      const items = this.store.investigations(run.id);
      const keys = run.input.collaboration!.structured?.keys;
      const owned = items.find((item) => item.owner === attempt.id && item.status === "claimed" && this.live(item));
      if (owned && command.key !== owned.key) {
        return { claimed: true, key: owned.key, leaseUntil: owned.leaseUntil, next: "Publish this contribution before claiming more work." };
      }
      const key = command.key ?? [...coverage.conflicts, ...coverage.missing].find((key) =>
        !items.some((item) => item.key === key && this.live(item)));
      if (!key) {
        if (!keys) throw new Error("Generic work_claim requires an explicit key, title and summary");
        return { claimed: false, reason: "No unclaimed gaps; wait for contributions or review shared findings", coverage: {
          completed: coverage.completed.length, total: coverage.total, conflicts: coverage.conflicts,
        } };
      }
      if (keys && !keys.includes(key)) throw new Error("Key is outside the declared structured contract");
      let item = items.find((i) => i.key === key);
      if (item && this.live(item) && item.owner !== attempt.id) return { claimed: false, key, reason: "Another live peer owns this work; choose a different key" };
      if (coverage.completed.includes(key) && !command.challenge) return { claimed: false, key, reason: "Already contributed; do not reread unless deliberately challenging evidence" };
      if (!item) {
        if (items.length >= 100) throw new Error("Investigation limit reached");
        if (!keys && (!command.title || !command.summary)) throw new Error("New generic work requires title and summary");
        item = { id: randomUUID(), runId: run.id, key, title: command.title ?? key.slice(0, 200),
          summary: command.summary ?? `Contribute evidence for ${key}`, status: "open", owner: null, leaseUntil: 0, evidence: [] };
      }
      item.status = "claimed"; item.owner = attempt.id;
      item.leaseUntil = Math.min(this.now() + 300000, attempt.deadline, run.deadline);
      this.store.save("investigations", item);
      this.store.event(run.id, "contribution.claimed", { attemptId: attempt.id, key, leaseUntil: item.leaseUntil }, this.now());
      return { claimed: true, key, leaseUntil: item.leaseUntil,
        next: "Inspect only this work item, publish its evidence immediately, then claim the next gap." };
    });
  }

  publish(attempt: Attempt, input: unknown) {
    const run = this.require(attempt);
    const command = contributionSchema.parse(input);
    const contract = run.input.collaboration!.structured;
    let record: Contribution["record"] = null;
    if (contract) {
      if (!contract.keys.includes(command.key)) throw new Error("Contribution key is outside the contract");
      if (!command.recordJson) throw new Error("Structured contribution requires recordJson: an explicitly JSON-encoded record");
      record = z.record(z.string(), z.json()).parse(JSON.parse(command.recordJson) as unknown);
      const validate = ajv.compile(contract.recordSchema);
      if (!validate(record)) throw new Error(`Record violates declared schema: ${ajv.errorsText(validate.errors)}`);
      if (record[contract.keyField] !== command.key) throw new Error("Record key does not match claimed work");
    } else if (command.recordJson) throw new Error("Generic contributions use summary/evidence, not recordJson");
    return this.store.transaction(() => {
      const active = this.active(run).filter((c) => c.key === command.key);
      const identical = active.find((c) => canonical(c.record ?? { summary: c.summary, evidence: c.evidence }) ===
        canonical(record ?? { summary: command.summary, evidence: command.evidence }));
      if (identical && (!command.resolves?.length ||
        canonical([...identical.supersedes].sort()) === canonical([...command.resolves].sort()))) {
        return { accepted: true, id: identical.id, idempotent: true };
      }
      const item = this.store.investigations(run.id).find((i) => i.key === command.key);
      if (!item || item.owner !== attempt.id || !this.live(item)) throw new Error("Claim or renew this work before publishing");
      const resolves = command.resolves ?? [];
      if (resolves.length && (new Set(resolves).size !== resolves.length ||
        canonical([...resolves].sort()) !== canonical(active.map((c) => c.id).sort()))) {
        throw new Error("Resolution must name every current contribution for this key, and no other IDs");
      }
      if (this.store.contributions(run.id).length >= 500) throw new Error("Contribution limit reached (500 per run)");
      const contribution: Contribution = { id: randomUUID(), runId: run.id, attemptId: attempt.id,
        key: command.key, summary: command.summary, evidence: command.evidence, record, supersedes: resolves, createdAt: this.now() };
      this.store.save("contributions", contribution);
      item.status = "done"; item.owner = null; item.leaseUntil = 0;
      item.summary = command.summary; item.evidence = command.evidence;
      this.store.save("investigations", item);
      attempt.progressTokens = attempt.tokens;
      this.store.save("attempts", attempt);
      this.store.event(run.id, "contribution.published", { attemptId: attempt.id, contributionId: contribution.id, key: command.key }, this.now());
      return { accepted: true, id: contribution.id, idempotent: false,
        next: "Partial progress saved, NOT overall success. Claim another gap; do not reread completed work.",
        coverage: this.progress(run) };
    });
  }

  progress(run: Run) {
    const { contributions: _contributions, ...coverage } = this.coverage(run);
    const tokens = this.store.attempts(run.id).reduce((sum, a) => sum + a.tokens, 0);
    return { ...coverage, tokens, tokensPerContribution: coverage.completed.length ? tokens / coverage.completed.length : null,
      reserveTokens: Math.ceil(run.input.maxTokens * (run.input.collaboration?.reservePercent ?? 25) / 100) };
  }

  assemble(run: Run): AgentResult | null {
    const contract = run.input.collaboration?.structured;
    if (!contract) return null;
    const coverage = this.coverage(run);
    if (coverage.missing.length || coverage.conflicts.length) return null;
    const records = contract.keys.map((key) => coverage.contributions.find((c) => c.key === key)!.record);
    const summary = JSON.stringify({ [contract.collection]: records });
    if (summary.length > 16000) throw new Error("Assembled answer exceeds result summary limit");
    return { outcome: "success", summary, evidence: coverage.contributions.map((c) => `Contribution ${c.id}: ${c.key}`).slice(0, 50), facts: [] };
  }
}
