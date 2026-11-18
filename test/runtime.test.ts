import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenCodeRuntime } from "../src/runtime.js";
import { agentOutputSchema } from "../src/domain.js";

test("OpenCode 1.18.34 adapter validates health, dispatch, permissions, usage and terminal state", async (t) => {
  let busy = true;
  let blocked = false;
  let finish = "tool-calls";
  let assistantError: unknown;
  let followup = false;
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown> : {};
    requests.push({ path: url.pathname, body });
    if (url.pathname !== "/global/health") assert.equal(url.searchParams.get("directory"), "/workspace with spaces");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/global/health") { res.end(JSON.stringify({ healthy: true, version: "1.18.34" })); return; }
    if (url.pathname === "/agent") { res.end('[{"name":"swarm-worker"}]'); return; }
    if (url.pathname === "/mcp") { res.end('{"swarm_memory":{"status":"connected"}}'); return; }
    if (url.pathname === "/session" && req.method === "POST") { res.end('{"id":"ses_test"}'); return; }
    if (url.pathname.endsWith("/prompt_async")) { res.statusCode = 204; res.end(); return; }
    if (url.pathname.endsWith("/abort")) { busy = false; res.end("true"); return; }
    if (url.pathname === "/session/status") { res.end(JSON.stringify(busy ? { ses_test: { type: "busy" } } : {})); return; }
    if (url.pathname === "/permission" || url.pathname === "/question") {
      res.end(JSON.stringify(blocked ? [{ sessionID: "ses_test" }] : [])); return;
    }
    res.end(JSON.stringify([
      { info: { id: "msg_user", role: "user", time: { created: 1 } }, parts: [] },
      { info: { id: "msg_answer", role: "assistant", time: { created: 2, completed: 3 },
        finish, error: assistantError, tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } }, cost: 0.02 },
      parts: [{ type: "text", text: '{"outcome":"success"}' },
        { type: "tool", tool: "swarm_memory_result_submit", state: { status: "error" } },
        { type: "tool", id: "part_read", tool: "read", state: { status: "completed", input: { filePath: "private-file" }, output: "secret-output" } },
        { type: "tool", tool: "bash", state: { status: "error" } }] },
      ...(followup ? [{ info: { id: "msg_followup", role: "user", time: { created: 4 } },
        parts: [{ type: "text", text: "HOST QUESTION CONTINUATION: 11111111-1111-4111-8111-111111111111. Continue." }] }] : []),
    ]));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  const runtime = new OpenCodeRuntime({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs: 2000,
    username: "opencode", passwordEnv: "SWARM_TEST_UNUSED_PASSWORD", expectedVersion: "1.18.34",
    agents: { commander: "swarm-planner", worker: "swarm-worker", verifier: "swarm-verifier" },
  });
  await runtime.health();
  const workspace = "/workspace with spaces";
  const id = await runtime.create(workspace, "test", "worker", true);
  const creation = requests.find((r) => r.path === "/session")!;
  assert.ok(JSON.stringify(creation.body.permission).includes('"permission":"task","pattern":"*","action":"deny"'));
  assert.ok(JSON.stringify(creation.body.permission).includes('"permission":"swarm_memory_result_submit","pattern":"*","action":"allow"'));
  for (const name of ["investigation", "peer_message", "peer_updates", "host_question"]) {
    assert.ok(JSON.stringify(creation.body.permission).includes(`"permission":"swarm_memory_${name}","pattern":"*","action":"allow"`));
  }
  await runtime.preflight(workspace);
  await runtime.dispatch(workspace, id, "Do the task", { providerID: "test", modelID: "economy" }, "worker");
  assert.equal(requests.find((r) => r.path.endsWith("prompt_async"))?.body.agent, "swarm-worker");
  assert.equal(requests.find((r) => r.path.endsWith("prompt_async"))?.body.format, undefined);
  assert.equal(agentOutputSchema("worker").$schema, undefined);
  assert.notDeepEqual(agentOutputSchema("commander"), agentOutputSchema("worker"));
  let state = await runtime.inspect(workspace, id);
  assert.equal(state.state, "busy");
  assert.equal(state.finalText, null);
  assert.equal(state.tokens, 21);
  assert.equal(state.cost, 0.02);
  assert.equal(state.toolCalls, 3);
  assert.equal(state.toolErrors, 2);
  assert.equal(state.submissionErrors, 1);
  assert.deepEqual(state.activity?.find((item) => item.id === "part_read"), {
    id: "part_read", at: 2, tool: "read", status: "completed",
  });
  assert.doesNotMatch(JSON.stringify(state.activity), /private-file|secret-output/);
  blocked = true;
  assert.equal((await runtime.inspect(workspace, id)).state, "blocked");
  blocked = false;
  finish = "stop";
  await runtime.abort(workspace, id);
  state = await runtime.inspect(workspace, id);
  assert.equal(state.state, "idle");
  assert.equal(state.finalText, '{"outcome":"success"}');
  assistantError = { name: "APIError", data: { statusCode: 402, isRetryable: false,
    message: "private account data", responseHeaders: { authorization: "secret" } } };
  state = await runtime.inspect(workspace, id);
  assert.equal(state.retryable, false);
  assert.match(state.error!, /HTTP 402.*intended subscription/);
  assert.doesNotMatch(state.error!, /private|secret/);
  assistantError = { name: "APIError", data: { statusCode: 503, isRetryable: true } };
  assert.equal((await runtime.inspect(workspace, id)).retryable, true);
  followup = true;
  state = await runtime.inspect(workspace, id);
  assert.equal(state.finalText, null, "Old assistant final cannot complete a new continuation");
  assert.equal(state.error, null, "Old assistant errors do not poison a new turn");
  assert.deepEqual(state.continuationIds, ["11111111-1111-4111-8111-111111111111"]);
  assert.equal(state.tokens, 21, "Usage must remain session cumulative");
});

test("request diagnostics identify preflight and submission endpoints without leaking bodies", async (t) => {
    let mode: "slow" | "unrelated" | "submit" | "body" | "submit-timeout" = "slow";
    let submissions = 0;
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url?.startsWith("/mcp")) {
        if (mode === "slow") return;
        if (mode === "body") { res.writeHead(200); res.flushHeaders(); return; }
        res.end(JSON.stringify({
          swarm_memory: { status: "connected" },
          ...(mode === "unrelated" ? { bridge: { status: "failed" } } : {}),
        }));
        return;
      }
      submissions++;
      if (mode === "submit-timeout") return;
      res.statusCode = 503;
      res.end('{"secret":"never-echo-provider-secret"}');
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(async () => { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
    const runtime = new OpenCodeRuntime({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs: 80,
      username: "opencode", passwordEnv: "SWARM_TEST_UNUSED_PASSWORD", expectedVersion: "1.18.34",
      agents: { commander: "swarm-planner", worker: "swarm-worker", verifier: "swarm-verifier" },
    });
    await assert.rejects(runtime.preflight("/workspace"), /GET \/mcp failed after \d+ms \(TimeoutError, timeout 80ms\)/);
    assert.equal(submissions, 0);
    mode = "body";
    await assert.rejects(runtime.preflight("/workspace"), /GET \/mcp failed after \d+ms/);
    mode = "unrelated";
    await assert.rejects(runtime.preflight("/workspace"), /unrelated MCP servers: bridge/);
    mode = "submit";
    await runtime.preflight("/workspace");
    await assert.rejects(runtime.dispatch("/workspace", "ses_test", "private prompt", { providerID: "test", modelID: "test" }, "worker"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /POST \/session\/ses_test\/prompt_async.*HTTP 503/);
        assert.doesNotMatch(error.message, /never-echo|private prompt/);
        return true;
      });
    assert.equal(submissions, 1);
    mode = "submit-timeout";
    await assert.rejects(runtime.dispatch("/workspace", "ses_test", "private prompt", { providerID: "test", modelID: "test" }, "worker"),
      /POST \/session\/ses_test\/prompt_async failed after \d+ms \(TimeoutError/);
    assert.equal(submissions, 2);
});
