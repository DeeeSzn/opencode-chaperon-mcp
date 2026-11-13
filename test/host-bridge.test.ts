import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HostBridge } from "../src/host-bridge.js";
import type { HostAdapter, HostTarget } from "../src/host-adapter.js";
import { Supervisor } from "../src/supervisor.js";
import { harness } from "./helpers.js";

class FakeHost implements HostAdapter {
  busy = false;
  validates = 0;
  sends: { turnId: string; message: string }[] = [];
  seen = new Set<string>();
  fail: "before" | "after" | null = null;
  beforeIntent?: () => void;
  async endpoints() { return [{ instanceId: "editor", pid: 123, protocolVersion: "1.1.0" }]; }
  async validate() { this.validates++; }
  async receipt(_target: HostTarget, turnId: string) { return this.seen.has(turnId); }
  async deliver(_target: HostTarget, turnId: string, message: string, beforeSend: () => void) {
    if (this.fail === "before") throw new Error("Host unavailable");
    if (this.busy) return "busy" as const;
    this.beforeIntent?.();
    beforeSend();
    this.sends.push({ turnId, message });
    if (this.fail === "after") throw new Error("Acknowledgement lost");
    this.seen.add(turnId);
    return "delivered" as const;
  }
}

function setup() {
  const h = harness();
  h.config.hostBridge = { registryDir: "/unused", timeoutMs: 100, deliveryMinutes: 1 };
  const adapter = new FakeHost();
  let time = Date.now();
  const bridge = () => new HostBridge(h.store, h.config, adapter, () => time);
  const target = { instanceId: "editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo };
  return { h, adapter, target, bridge, advance(ms: number) { time += ms; } };
}

test("host registration is opt-in, repository-bound, expiring and idempotent", async (t) => {
  const s = setup();
  t.after(() => s.h.cleanup());
  const bridge = s.bridge();
  const binding = await bridge.register({ ...s.target, minutes: 1 });
  assert.equal((await bridge.register({ ...s.target, minutes: 120 })).id, binding.id);
  assert.equal(bridge.binding(binding.id).expiresAt, binding.expiresAt);
  assert.throws(() => bridge.binding(binding.id, "/other"), /different repository/);
  await assert.rejects(bridge.register({ ...s.target, repository: s.h.root }), /outside/);
  assert.equal(s.adapter.validates, 2);
  s.advance(60001);
  assert.throws(() => bridge.binding(binding.id), /expired/);
  const disabled = new HostBridge(s.h.store, { ...s.h.config, hostBridge: undefined }, undefined);
  await assert.rejects(disabled.endpoints(), /disabled/);
});

test("revoking a binding during host preflight cannot resurrect or dispatch a cancelled callback", async (t) => {
  const s = setup();
  t.after(() => s.h.cleanup());
  const bridge = s.bridge();
  const binding = await bridge.register(s.target);
  bridge.enqueue(binding.id, "revoke-during-preflight", "probe");
  s.adapter.beforeIntent = () => { bridge.revoke(binding.id); };
  await bridge.tick();
  assert.equal(bridge.deliveries(binding.id)[0]!.state, "cancelled");
  assert.equal(s.adapter.sends.length, 0);
});

test("expired run bindings record non-delivery instead of silently omitting completion", async (t) => {
  const s = setup();
  t.after(() => s.h.cleanup());
  const bridge = s.bridge();
  const binding = await bridge.register({ ...s.target, minutes: 1 });
  const supervisor = new Supervisor(s.h.store, s.h.config, s.h.runtime, s.h.workspaces, "test-secret", Date.now, s.adapter);
  const run = await supervisor.start({
    idempotencyKey: "expired-host", goal: "Test", acceptance: ["Prove result"],
    repository: s.h.repo, hostBindingId: binding.id,
  });
  s.advance(60001);
  const stored = s.h.store.run(run.id);
  stored.status = "succeeded";
  s.h.store.save("runs", stored);
  await bridge.tick();
  await bridge.tick();
  assert.equal(bridge.deliveries(binding.id).length, 1);
  assert.equal(bridge.deliveries(binding.id)[0]!.state, "expired");
  assert.equal(s.adapter.sends.length, 0);
});

test("callbacks wait for idle, deduplicate across restarts, and do not replay delivered messages", async (t) => {
  const s = setup();
  t.after(() => s.h.cleanup());
  let bridge = s.bridge();
  const binding = await bridge.register(s.target);
  const delivery = bridge.enqueue(binding.id, "probe", "probe");
  assert.equal(bridge.enqueue(binding.id, "probe", "probe").id, delivery.id);
  assert.throws(() => bridge.enqueue(binding.id, "probe", "progress"), /different input/);
  s.adapter.busy = true;
  await bridge.tick();
  assert.equal(s.adapter.sends.length, 0);
  assert.equal(bridge.deliveries(binding.id)[0]!.state, "pending");
  s.h.restart();
  bridge = s.bridge();
  s.advance(30001);
  s.adapter.busy = false;
  await Promise.all([bridge.tick(), bridge.tick()]);
  assert.equal(s.adapter.sends.length, 1);
  assert.equal(bridge.deliveries(binding.id)[0]!.state, "delivered");
  await s.bridge().tick();
  assert.equal(s.adapter.sends.length, 1);
});

test("ambiguous sends reconcile by correlation ID and are never automatically resent", async (t) => {
  const s = setup();
  t.after(() => s.h.cleanup());
  let bridge = s.bridge();
  const binding = await bridge.register(s.target);
  const delivery = bridge.enqueue(binding.id, "probe", "probe");
  s.adapter.fail = "after";
  await bridge.tick();
  assert.equal(bridge.deliveries(binding.id)[0]!.state, "uncertain");
  s.h.restart();
  bridge = s.bridge();
  s.advance(30001);
  await bridge.tick();
  assert.equal(s.adapter.sends.length, 1);
  assert.equal(bridge.deliveries(binding.id)[0]!.state, "uncertain");
  s.adapter.seen.add(delivery.turnId);
  s.advance(30001);
  await bridge.tick();
  // The delivery TTL has expired: ambiguity remains visible, never reset to pending.
  assert.equal(bridge.deliveries(binding.id)[0]!.state, "uncertain");
  assert.equal(s.adapter.sends.length, 1);
});

test("crash-persisted send intent is recovered without a second dispatch", async (t) => {
  const s = setup();
  t.after(() => s.h.cleanup());
  const bridge = s.bridge();
  const binding = await bridge.register(s.target);
  const delivery = bridge.enqueue(binding.id, "probe", "probe");
  delivery.state = "sending";
  s.h.store.save("host_deliveries", delivery);
  s.adapter.seen.add(delivery.turnId);
  s.h.restart();
  const recovered = s.bridge();
  await recovered.tick();
  assert.equal(recovered.deliveries(binding.id)[0]!.state, "delivered");
  assert.equal(s.adapter.sends.length, 0);
});

test("revocation and expiry cancel unsent callbacks; repeated transport failures stop explicitly", async (t) => {
  const s = setup();
  t.after(() => s.h.cleanup());
  const bridge = s.bridge();
  const binding = await bridge.register(s.target);
  bridge.enqueue(binding.id, "cancel", "probe");
  bridge.revoke(binding.id);
  await bridge.tick();
  assert.equal(bridge.deliveries(binding.id)[0]!.state, "cancelled");
  assert.throws(() => bridge.enqueue(binding.id, "new", "probe"), /revoked/);
  const next = await bridge.register(s.target);
  bridge.enqueue(next.id, "expire", "probe");
  s.advance(60001);
  await bridge.tick();
  assert.equal(bridge.deliveries(next.id)[0]!.state, "expired");
  s.h.config.hostBridge!.deliveryMinutes = 60;
  bridge.enqueue(next.id, "fail", "probe");
  s.adapter.fail = "before";
  for (let i = 0; i < 5; i++) { await bridge.tick(); s.advance(30001); }
  assert.equal(bridge.deliveries(next.id).find((d) => d.key === "fail")!.state, "failed");
  assert.equal(s.adapter.sends.length, 0);
});

test("automatic run-state callbacks and worker requests stay scoped to the registered run", async (t) => {
  const s = setup();
  t.after(() => s.h.cleanup());
  const supervisor = new Supervisor(s.h.store, s.h.config, s.h.runtime, s.h.workspaces, "test-secret", Date.now, s.adapter);
  const binding = await supervisor.bridge.register(s.target);
  await assert.rejects(supervisor.start({
    idempotencyKey: "bad", goal: "Test", acceptance: ["Evidence"], repository: s.h.repo, hostBindingId: randomUUID(),
  }), /not found/);
  const run = await supervisor.start({
    idempotencyKey: "host-run", goal: "Test", acceptance: ["Evidence"], repository: s.h.repo, hostBindingId: binding.id,
  });
  await supervisor.tick();
  const attempt = s.h.store.attempts(run.id)[0]!;
  assert.throws(() => supervisor.notifyHost(`${attempt.id}.forged`, "update"), /capability/i);
  const delivery = supervisor.notifyHost(supervisor.capability(attempt), "update");
  assert.equal(delivery.runId, run.id);
  assert.equal(supervisor.notifyHost(supervisor.capability(attempt), "update").id, delivery.id);
  for (let i = 0; i < 9; i++) supervisor.notifyHost(supervisor.capability(attempt), `update-${i}`);
  assert.throws(() => supervisor.notifyHost(supervisor.capability(attempt), "spam"), /ten progress/);
  const stored = s.h.store.run(run.id);
  stored.status = "succeeded";
  s.h.store.save("runs", stored);
  await supervisor.bridge.tick();
  await supervisor.bridge.tick();
  assert.equal(s.h.store.hostDeliveries(binding.id).filter((d) => d.kind === "run-state").length, 1);
  assert.ok(s.adapter.sends.every((send) => send.message.includes(run.id)));
});
