import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { OpenCodeRuntime } from "../src/runtime.js";
import { Supervisor } from "../src/supervisor.js";
import { harness, plan, success } from "./helpers.js";
import type { Role } from "../src/domain.js";

test("submitted results drive HTTP dependency-ordered workers and independent verifier to completion", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const sessions = new Map<string, { role: Role; result?: unknown; format?: unknown }>();
  const submissions: Role[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    res.setHeader("Content-Type", "application/json");
    const send = (data: unknown) => res.end(JSON.stringify(data));
    if (url.pathname === "/global/health") { send({ healthy: true, version: "1.18.34" }); return; }
    if (url.pathname === "/agent") { send(["commander", "worker", "verifier"].map((name) => ({ name }))); return; }
    if (url.pathname === "/mcp") { send({ swarm_memory: { status: "connected" } }); return; }
    if (url.pathname === "/session" && req.method === "POST") {
      const { agent } = z.object({ agent: z.enum(["commander", "worker", "verifier"]) }).parse(body);
      const id = `ses_${sessions.size}`;
      sessions.set(id, { role: agent });
      send({ id }); return;
    }
    if (["/permission", "/question"].includes(url.pathname)) { send([]); return; }
    if (url.pathname === "/session/status") { send({}); return; }
    const id = url.pathname.split("/")[2]!;
    const session = sessions.get(id);
    assert.ok(session);
    if (url.pathname.endsWith("/prompt_async")) {
      const payload = z.object({ parts: z.array(z.object({ text: z.string() })) }).parse(body);
      assert.match(payload.parts[0]!.text, /call swarm_memory_(plan|result)_submit/);
      submissions.push(session.role);
      if (session.role === "commander") {
        const dag = plan(2);
        dag.tasks[1]!.dependsOn = ["task-0"];
        session.result = dag;
      } else {
        if (session.role === "worker" && submissions.filter((r) => r === "worker").length === 2) {
          assert.match(payload.parts[0]!.text, /Dependency results:.*Validated result/);
        }
        session.result = success;
      }
      const attempt = h.store.attempts().find((a) => a.sessionId === id)!;
      supervisor.submit(supervisor.capability(attempt), session.role === "commander" ? "plan" : "result", session.result);
      res.statusCode = 204; res.end(); return;
    }
    if (url.pathname.endsWith("/message")) {
      send([
        { info: { id: "user", role: "user", time: { created: 1 }, format: session.format }, parts: [] },
        { info: { id: "answer", role: "assistant", time: { created: 2, completed: 3 },
          finish: "stop", tokens: { input: 20, output: 5 } },
          parts: [{ type: "text", text: "NOT JSON: this text must never be parsed as the result" }] },
      ]); return;
    }
    throw new Error(`Unexpected endpoint ${url.pathname}`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const runtime = new OpenCodeRuntime({
    ...h.config.opencode, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    agents: { commander: "commander", worker: "worker", verifier: "verifier" },
  });
  const supervisor = new Supervisor(h.store, h.config, runtime, h.workspaces, "test-secret");
  const run = await supervisor.start({
    idempotencyKey: "structured", repository: h.repo, goal: "Inspect source",
    acceptance: ["Cite evidence"], maxAgents: 2,
  });
  for (let i = 0; i < 6 && h.store.run(run.id).status !== "succeeded"; i++) await supervisor.tick();
  assert.equal(h.store.run(run.id).status, "succeeded");
  assert.deepEqual(submissions, ["commander", "worker", "worker", "verifier"]);
  assert.equal(h.store.facts(run.id).at(-1)?.kind, "verified");
  assert.equal(supervisor.status(run.id).usage.tokens, 100);
});
