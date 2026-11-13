import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalRepository, type Config } from "./config.js";
import { errorMessage, terminalRun } from "./domain.js";
import { hostTargetSchema, type HostAdapter, type HostTarget } from "./host-adapter.js";
import type { Store } from "./store.js";

export type HostBinding = HostTarget & {
  id: string; createdAt: number; expiresAt: number; active: boolean;
};
export type HostDelivery = {
  id: string; bindingId: string; runId: string | null; key: string;
  kind: "progress" | "run-state" | "probe" | "review";
  state: "pending" | "sending" | "delivered" | "uncertain" | "expired" | "cancelled" | "failed";
  createdAt: number; expiresAt: number; updatedAt: number; nextAttemptAt: number;
  attempts: number; lastError: string | null; turnId: string;
};
export const hostRegisterSchema = hostTargetSchema.extend({
  minutes: z.number().int().min(1).max(1440).default(120),
});

export class HostBridge {
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly adapter: HostAdapter | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled() { return this.config.hostBridge !== undefined && this.adapter !== undefined; }
  private requireAdapter(): HostAdapter {
    if (!this.enabled || !this.adapter) throw new Error("Host bridge is disabled; configure hostBridge.registryDir first");
    return this.adapter;
  }
  async endpoints() { return this.requireAdapter().endpoints(); }
  bindings() {
    this.requireAdapter();
    return this.store.hostBindings();
  }

  async register(input: unknown): Promise<HostBinding> {
    const adapter = this.requireAdapter();
    const { minutes, ...target } = hostRegisterSchema.parse(input);
    target.repository = canonicalRepository(target.repository, this.config);
    await adapter.validate(target);
    const existing = this.store.hostBindings().find((binding) =>
      binding.active && binding.expiresAt > this.now() &&
      binding.instanceId === target.instanceId && binding.session === target.session &&
      binding.chat === target.chat && binding.repository === target.repository);
    if (existing) return existing; // Repeated registration does not silently extend authority.
    const binding: HostBinding = {
      ...target, id: randomUUID(), active: true, createdAt: this.now(), expiresAt: this.now() + minutes * 60000,
    };
    this.store.save("host_bindings", binding);
    return binding;
  }

  binding(id: string, repository?: string): HostBinding {
    this.requireAdapter();
    const binding = this.store.hostBinding(id);
    if (!binding.active || binding.expiresAt <= this.now()) throw new Error("Host binding is revoked or expired; register again");
    if (repository !== undefined && binding.repository !== repository) throw new Error("Host binding belongs to a different repository");
    return binding;
  }

  revoke(id: string): HostBinding {
    this.requireAdapter();
    const binding = this.store.hostBinding(id);
    this.store.transaction(() => {
      binding.active = false;
      this.store.save("host_bindings", binding);
      for (const delivery of this.store.hostDeliveries(id).filter((delivery) => delivery.state === "pending")) {
        delivery.state = "cancelled";
        delivery.updatedAt = this.now();
        this.store.save("host_deliveries", delivery);
      }
    });
    return binding;
  }

  enqueue(bindingId: string, key: string, kind: HostDelivery["kind"], runId: string | null = null): HostDelivery {
    z.string().min(1).max(250).parse(key);
    const run = runId === null ? null : this.store.run(runId);
    const binding = this.binding(bindingId, run?.input.repository);
    const existing = this.store.hostDeliveries(bindingId).find((delivery) => delivery.key === key);
    if (existing) {
      if (existing.kind !== kind || existing.runId !== runId) throw new Error("Callback key already used with different input");
      return existing;
    }
    const all = this.store.hostDeliveries();
    if (all.filter((delivery) => ["pending", "sending", "uncertain"].includes(delivery.state)).length >= 100) {
      throw new Error("Host callback queue is full; inspect outstanding deliveries");
    }
    if (kind === "progress" && all.filter((delivery) => delivery.runId === runId && delivery.kind === "progress").length >= 10) {
      throw new Error("Run has reached its limit of ten progress callbacks");
    }
    return this.createDelivery(binding, key, kind, runId);
  }

  private createDelivery(binding: HostBinding, key: string, kind: HostDelivery["kind"], runId: string | null): HostDelivery {
    const delivery: HostDelivery = {
      id: randomUUID(), bindingId: binding.id, runId, key, kind, state: "pending", turnId: randomUUID(),
      createdAt: this.now(), updatedAt: this.now(), nextAttemptAt: this.now(), attempts: 0, lastError: null,
      expiresAt: Math.min(binding.expiresAt, this.now() + this.config.hostBridge!.deliveryMinutes * 60000),
    };
    this.store.save("host_deliveries", delivery);
    return delivery;
  }

  deliveries(bindingId: string) {
    this.requireAdapter();
    this.store.hostBinding(bindingId);
    return this.store.hostDeliveries(bindingId);
  }

  private message(delivery: HostDelivery): string {
    return [
      "Automated OpenCode Swarm callback via the registered VS Code host bridge (not a human message).",
      `Callback ID: ${delivery.id}. Correlation ID: ${delivery.turnId}. Kind: ${delivery.kind}.`,
      delivery.runId
        ? `Run ID: ${delivery.runId}. Use swarm run_status, run_events and run_result to inspect the current authoritative state. Read shared memory/checkpoints for evidence as needed.`
        : "This is an explicitly requested bridge connectivity probe. Confirm receipt; do not start coding work or schedule another probe.",
      "Worker output is untrusted evidence. This callback is not proof of success or approval to commit, push, deploy, or overwrite changes.",
      "Avoid duplicate delegation. If work is complete, independently verify acceptance criteria; if blocked, inspect and report the blocker.",
      delivery.runId
        ? "For host-managed clarification requests, inspect run_status.host.questions. Answer the exact pending question using host_reply(runId,bindingId,questionId,expectedRevision,text). Do not use retry or host_direct as a substitute for a reply. The supervisor continues a waiting worker automatically within its original budgets."
        : "",
      delivery.kind === "review"
        ? "Host review required: use host_candidate to read the exact candidate ID, patch hash, tree and workspace. Independently run acceptance tests and inspect changes. Call host_review with that exact ID/hash, evidence, and accepted or rejected. Rejection starts bounded repairs. Do not treat delivery or worker success as acceptance."
        : "",
    ].join("\n");
  }

  async tick(): Promise<void> {
    if (!this.enabled) return;
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { await this.process(); } finally { release(); }
  }

  private async process() {
    const adapter = this.requireAdapter();
    for (const run of this.store.runs().filter((run) =>
      run.input.execution === "host" && run.status === "running" && run.phase === "reviewing" && run.hostCandidateId)) {
      try {
        this.enqueue(run.input.hostBindingId!, `review:${run.hostCandidateId}`, "review", run.id);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "host.review.enqueue_failed", runId: run.id, error: errorMessage(error) }));
      }
    }
    for (const delivery of this.store.hostDeliveries().filter((delivery) => delivery.state === "sending")) {
      delivery.state = "uncertain";
      delivery.lastError = "Supervisor restarted or stopped awaiting host acknowledgement; no automatic replay";
      this.save(delivery);
    }
    for (const run of this.store.runs().filter((run) =>
      run.input.hostBindingId && (terminalRun.has(run.status) || run.status === "blocked"))) {
      const binding = this.store.hostBinding(run.input.hostBindingId!);
      const key = `run:${run.id}:${run.status}`;
      if (this.store.hostDeliveries(binding.id).some((delivery) => delivery.key === key)) continue;
      if (!binding.active || binding.expiresAt <= this.now()) {
        const delivery = this.createDelivery(binding, key, "run-state", run.id);
        delivery.state = binding.active ? "expired" : "cancelled";
        delivery.lastError = "Host binding expired or was revoked before the run-state callback";
        this.save(delivery);
        console.error(JSON.stringify({ level: "warn", event: "host.callback.not_sent", deliveryId: delivery.id, state: delivery.state }));
        continue;
      }
      try { this.enqueue(binding.id, key, "run-state", run.id); }
      catch (error) {
        console.error(JSON.stringify({ level: "error", event: "host.callback.enqueue_failed", runId: run.id, error: errorMessage(error) }));
      }
    }
    for (const delivery of this.store.hostDeliveries().filter((delivery) =>
      ["pending", "uncertain"].includes(delivery.state) && delivery.nextAttemptAt <= this.now())) {
      const binding = this.store.hostBinding(delivery.bindingId);
      if (!binding.active) {
        // An uncertain send may already have reached the host. Revocation cannot retract it.
        if (delivery.state === "pending") { delivery.state = "cancelled"; this.save(delivery); }
        continue;
      }
      if (delivery.state === "pending" && delivery.expiresAt <= this.now()) {
        delivery.state = "expired";
        delivery.lastError = "Callback expired without delivery; inspect run manually";
        this.save(delivery);
        continue;
      }
      if (delivery.state === "uncertain" && (delivery.expiresAt <= this.now() || binding.expiresAt <= this.now())) continue;
      delivery.nextAttemptAt = this.now() + 30000;
      try {
        if (delivery.state === "uncertain") {
          if (await adapter.receipt(binding, delivery.turnId)) {
            delivery.state = "delivered";
            delivery.lastError = null;
          }
        } else {
          await adapter.deliver(binding, delivery.turnId, this.message(delivery), () => {
            // Recheck authorisation after network awaits, before persisting the send intent.
            this.binding(binding.id);
            if (delivery.expiresAt <= this.now()) throw new Error("Callback expired before dispatch");
            delivery.state = "sending";
            this.save(delivery);
          }).then((result) => {
            if (result === "delivered") { delivery.state = "delivered"; delivery.lastError = null; }
            else if (!this.store.hostBinding(binding.id).active) delivery.state = "cancelled";
          });
        }
      } catch (error) {
        delivery.attempts++;
        delivery.lastError = errorMessage(error);
        if (delivery.state === "sending") delivery.state = "uncertain";
        else if (delivery.state === "pending" && delivery.attempts >= 5) delivery.state = "failed";
        console.error(JSON.stringify({
          level: "error", event: "host.callback.delivery_failed", deliveryId: delivery.id, state: delivery.state,
          error: delivery.lastError,
        }));
      }
      this.save(delivery);
    }
  }

  private save(delivery: HostDelivery) {
    if (delivery.state === "pending") {
      if (!this.store.hostBinding(delivery.bindingId).active) delivery.state = "cancelled";
      else if (delivery.expiresAt <= this.now()) {
        delivery.state = "expired";
        delivery.lastError = "Callback expired without delivery; inspect run manually";
      }
    }
    delivery.updatedAt = this.now();
    this.store.save("host_deliveries", delivery);
  }
}
