import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { AhpHostAdapter, type HostTarget } from "../src/host-adapter.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "swarm-ahp-"));
  const registry = join(root, "entries");
  await mkdir(registry, { mode: 0o700 });
  const socketPath = join(root, "host.sock");
  const http = createServer();
  const websocket = new WebSocketServer({ noServer: true });
  let authenticated = 0;
  let badAuth = false;
  let busy = false;
  let wrongWorkspace = false;
  let wrongChat = false;
  let hang = false;
  let dropAck = false;
  let archived = false;
  const token = "test-host-token-never-returned";
  const target: HostTarget = {
    instanceId: "test-editor", session: `ahp-session:/${randomUUID()}`,
    chat: `ahp-chat:/${randomUUID()}`, repository: root,
  };
  const actions: Record<string, unknown>[] = [];
  http.on("upgrade", (request, socket, head) => {
    if (badAuth || new URL(request.url!, "http://localhost").searchParams.get("tkn") !== token) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    authenticated++;
    websocket.handleUpgrade(request, socket, head, (client) => websocket.emit("connection", client));
  });
  websocket.on("connection", (client) => {
    client.on("message", (raw) => {
      const request = z.object({
        id: z.number().optional(), method: z.string(),
        params: z.object({ channel: z.string(), action: z.record(z.string(), z.unknown()).optional() }).passthrough(),
      }).parse(JSON.parse(raw.toString()) as unknown);
      if (hang) return;
      if (request.method === "initialize") {
        client.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "1.1.0" } }));
      } else if (request.method === "subscribe") {
        const channel = request.params.channel;
        const state = channel === target.session ? {
          provider: "copilotcli", status: archived ? 65 : 33,
          workingDirectories: [`file://${wrongWorkspace ? "/wrong" : root}`],
          chats: [{ resource: wrongChat ? "ahp-chat:/wrong" : target.chat }],
        } : {
          resource: channel, status: busy ? 8 : 1,
          activeTurn: busy ? { id: "busy-turn" } : undefined,
          turns: actions.map((action) => ({ id: randomUUID(), message: action.message })),
        };
        client.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { snapshot: { resource: channel, state } } }));
      } else if (request.method === "dispatchAction") {
        actions.push(request.params.action!);
        if (dropAck) { client.terminate(); return; }
        client.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: {
          channel: request.params.channel, action: request.params.action, serverSeq: 1,
        } }));
      }
    });
  });
  await new Promise<void>((ready, reject) => {
    http.once("error", reject);
    http.listen(socketPath, ready);
  });
  const entryPath = join(registry, `${"a".repeat(64)}.json`);
  const entry = {
    schemaVersion: 2, type: "editor", instanceId: target.instanceId, pid: process.pid,
    protocolVersion: "1.1.0", connectionToken: token, endpoint: { type: "socket", path: socketPath },
  };
  await writeFile(entryPath, JSON.stringify(entry), { mode: 0o600 });
  const adapter = new AhpHostAdapter({ registryDir: registry, timeoutMs: 150, deliveryMinutes: 60 });
  return {
    adapter, target, actions, root, entryPath, entry, registry,
    authenticated: () => authenticated,
    busy(value: boolean) { busy = value; }, wrongWorkspace() { wrongWorkspace = true; },
    wrongChat() { wrongChat = true; }, badAuth() { badAuth = true; },
    hang() { hang = true; }, dropAck() { dropAck = true; }, archived() { archived = true; },
    async close() {
      for (const client of websocket.clients) client.terminate();
      await new Promise<void>((done) => websocket.close(() => done()));
      await new Promise<void>((done, reject) => http.close((error) => error ? reject(error) : done()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("AHP authenticates, validates exact chat/workspace, waits for idle and queues one correlated message", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const endpoints = await f.adapter.endpoints();
  assert.equal(endpoints.length, 1);
  assert.ok(!JSON.stringify(endpoints).includes(f.entry.connectionToken));
  await f.adapter.validate(f.target);
  let intents = 0;
  const turn = randomUUID();
  f.busy(true);
  assert.equal(await f.adapter.deliver(f.target, turn, "callback", () => intents++), "busy");
  assert.equal(intents, 0);
  f.busy(false);
  assert.equal(await f.adapter.deliver(f.target, turn, "callback", () => intents++), "delivered");
  assert.equal(intents, 1);
  assert.equal(f.actions.length, 1);
  assert.equal(f.actions[0]!.type, "chat/pendingMessageSet");
  assert.equal(f.actions[0]!.kind, "queued");
  assert.equal(await f.adapter.receipt(f.target, turn), true);
  assert.equal(await f.adapter.receipt(f.target, randomUUID()), false);
  assert.ok(f.authenticated() >= 5);
});

test("AHP rejects chat mismatch, workspace mismatch and archived sessions before sending", async (t) => {
  for (const mode of ["wrongChat", "wrongWorkspace", "archived"] as const) {
    const f = await fixture();
    t.after(() => f.close());
    f[mode]();
    await assert.rejects(f.adapter.deliver(f.target, randomUUID(), "callback", () => assert.fail("Must not dispatch")));
    assert.equal(f.actions.length, 0);
  }
});

test("AHP rejects unsafe registry permissions, unsupported versions and unknown instances", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  await chmod(f.entryPath, 0o644);
  await assert.rejects(f.adapter.endpoints(), /owner-only/);
  await chmod(f.entryPath, 0o600);
  await assert.rejects(f.adapter.validate({ ...f.target, instanceId: "not-this-editor" }), /unavailable/);
  await writeFile(f.entryPath, JSON.stringify({ ...f.entry, protocolVersion: "99.0.0" }));
  assert.deepEqual(await f.adapter.endpoints(), []);
  await chmod(f.registry, 0o755);
  await assert.rejects(f.adapter.endpoints(), /owner-only directory/);
});

test("AHP authentication and timeout errors do not expose tokens; lost ACK can be reconciled", async (t) => {
  const auth = await fixture();
  t.after(() => auth.close());
  auth.badAuth();
  await assert.rejects(auth.adapter.validate(auth.target), (error: unknown) =>
    error instanceof Error && !error.message.includes(auth.entry.connectionToken) && /transport/.test(error.message));
  const hanging = await fixture();
  t.after(() => hanging.close());
  hanging.hang();
  await assert.rejects(hanging.adapter.validate(hanging.target), /timed out/);
  const lost = await fixture();
  t.after(() => lost.close());
  lost.dropAck();
  const turn = randomUUID();
  await assert.rejects(lost.adapter.deliver(lost.target, turn, "callback", () => {}), /transport/);
  assert.equal(await lost.adapter.receipt(lost.target, turn), true);
});
