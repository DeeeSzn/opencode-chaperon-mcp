import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { checkpointSchema, contributionSchema, errorMessage, factInputSchema, investigationToolSchema, peerMessageToolSchema, planSchema, resultSchema, runInputSchema, workClaimSchema } from "./domain.js";
import type { Supervisor } from "./supervisor.js";
import { hostRegisterSchema } from "./host-bridge.js";
import { hostDirectionSchema, hostQuestionSchema, hostReplySchema, hostReviewSchema } from "./host-control.js";
import { workerEvidenceWarning } from "./conversation.js";

const text = (value: unknown) => ({
  content: [
    { type: "text" as const, text: JSON.stringify(value) },
    { type: "text" as const, text: workerEvidenceWarning },
  ],
});
const peerResponse = (value: ReturnType<Supervisor["peerTool"]>) =>
  value && "isError" in value ? { ...text(value), isError: true } : text(value);

export function createMcp(supervisor: Supervisor, worker: boolean): McpServer {
  const server = new McpServer({ name: worker ? "swarm-memory" : "opencode-swarm", version: "0.1.0" });
  if (!worker) {
    server.registerTool("host_view_runs", {
      description: "Companion read-only: list the latest 50 runs for one exact live host binding. No prompts, claims, capabilities or unrelated repository state.",
      inputSchema: { bindingId: z.string().uuid() },
    }, async ({ bindingId }) => text(supervisor.viewerRuns(bindingId)));
    server.registerTool("host_view_feed", {
      description: "Companion read-only: page recorded exchanges and safe lifecycle/tool activity for a bound run. Upsert interactions by ID; independent cursors replay updates. Not private reasoning or raw tool inputs/results.",
      inputSchema: {
        bindingId: z.string().uuid(), runId: z.string().uuid(),
        after: z.number().int().nonnegative().default(0),
        eventAfter: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(200).default(100),
      },
    }, async ({ bindingId, runId, after, eventAfter, limit }) =>
      text(supervisor.viewerFeed(bindingId, runId, after, eventAfter, limit)));
    server.registerTool("host_reply", {
      description: "Answer an exact pending question from run_status.host.questions. Immutable/idempotent reply; expectedRevision fences stale answers. Automatically continues a waiting worker in the same session/workspace, under the original budgets, without a failure retry. Never bypasses pause, cancellation, expiry or uncertain dispatch.",
      inputSchema: hostReplySchema,
    }, async (input) => text(await supervisor.hostReply(input)));
    server.registerTool("host_rebind", {
      description: "Explicitly move a host-managed assignment to a new live binding for the SAME repository after expiry/editor replacement. previousBindingId prevents lost updates. Cancels only unsent old callbacks; cannot retract uncertain/delivered messages or already-open terminals. Does not silently resume blocked work or replay terminal claims.",
      inputSchema: { runId: z.string().uuid(), previousBindingId: z.string().uuid(), bindingId: z.string().uuid() },
    }, async ({ runId, previousBindingId, bindingId }) => text(supervisor.hostRebind(runId, previousBindingId, bindingId)));
    server.registerTool("host_direct", {
      description: "Send durable, versioned directions to a host-managed run. expectedRevision prevents lost updates; key makes retries idempotent. checkpoint is cooperative polling; interrupt fences active attempts immediately, aborts them on reconciliation and restarts bounded work from saved checkpoints. Partial worktrees are retained, not automatically merged.",
      inputSchema: hostDirectionSchema,
    }, async (input) => text(await supervisor.hostDirect(input)));
    server.registerTool("host_candidate", {
      description: "Read a host-managed run's pinned candidates, exact tree/patch hash, integration review workspace, acceptance criteria and worker evidence. Independently inspect/test before host_review. Never equate worker output with verified success.",
      inputSchema: { runId: z.string().uuid(), candidateId: z.string().uuid().optional() },
    }, async ({ runId, candidateId }) => {
      const status = supervisor.status(runId);
      if (!status.host) throw new Error("Not a host-managed assignment");
      const selectedId = candidateId ?? status.run.hostCandidateId;
      const candidate = selectedId ? supervisor.store.hostCandidate(selectedId) : null;
      if (candidate && candidate.runId !== runId) throw new Error("Candidate belongs to another assignment");
      return text({ ...status.host, candidate, currentCandidateId: status.run.hostCandidateId,
        workspace: status.run.integrationPath, acceptance: status.run.input.acceptance, goal: status.run.input.goal });
    });
    server.registerTool("host_review", {
      description: "Host only: persist independent acceptance/rejection of an exact pinned candidate/hash with fresh test evidence and feedback. Rejection starts bounded fix-forward repair, optionally with a new repairPlan. Acceptance is not application unless autoApply was explicitly enabled at admission. Immutable/idempotent decision.",
      inputSchema: hostReviewSchema,
    }, async (input) => text(await supervisor.hostReview(input)));
    server.registerTool("host_apply", {
      description: "Apply only the exact host-accepted candidate to its original repository, requiring unchanged HEAD and clean index/worktree. Stages accepted changes; never commits/pushes. Dirty/stale checkouts are refused. Inspect applicationError before explicit retry.",
      inputSchema: { runId: z.string().uuid(), bindingId: z.string().uuid(), candidateId: z.string().uuid(), patchHash: z.string().min(1).max(64) },
    }, async ({ runId, bindingId, candidateId, patchHash }) => text(await supervisor.hostApply(runId, bindingId, candidateId, patchHash)));
    server.registerTool("host_terminal_claim", {
      description: "VS Code companion only: atomically claim one requested visible worker terminal for an exact live host binding. Claims are not automatically replayed after uncertain client failure.",
      inputSchema: { bindingId: z.string().uuid() },
    }, async ({ bindingId }) => text(supervisor.claimHostTerminal(bindingId)));
    server.registerTool("host_terminal_ack", {
      description: "VS Code companion only: record terminal creation or explicit failure using the one-use claim. Opened means terminal created, not TUI readiness or coding success.",
      inputSchema: { bindingId: z.string().uuid(), attemptId: z.string().uuid(), claim: z.string().uuid(), error: z.string().min(1).max(2000).optional() },
    }, async ({ bindingId, attemptId, claim, error }) => text(supervisor.acknowledgeHostTerminal(bindingId, attemptId, claim, error)));
  }
  if (worker) {
    server.registerTool("host_question", {
      description: "Host-managed work only: persist a correlated clarification question and checkpoint, then END this turn without result_submit or polling. The supervisor queues an idle-host callback, waits at most waitSeconds (default 300, max 1800) within original deadlines, and continues this same session after host_reply. At most ten questions/progress callbacks per run. key is idempotent per attempt.",
      inputSchema: hostQuestionSchema,
    }, async (input) => text(supervisor.hostQuestion(input)));
    server.registerTool("host_updates", {
      description: "Host-managed assignments: read current versioned host directions before work, at checkpoints and before result submission. Then acknowledge the returned revision using host_ack. No busy waiting.",
      inputSchema: { capability: z.string().max(200) },
    }, async ({ capability }) => text(supervisor.hostUpdates(capability)));
    server.registerTool("host_ack", {
      description: "Acknowledge the exact host revision read using host_updates. Required before host-mode result submission; stale acknowledgements are rejected.",
      inputSchema: { capability: z.string().max(200), revision: z.number().int().nonnegative() },
    }, async ({ capability, revision }) => text(supervisor.hostAcknowledge(capability, revision)));
    if (supervisor.bridge.enabled) {
      server.registerTool("host_notify", {
        description: "Request an idle-host callback for YOUR run only. Save evidence/checkpoint first. key is idempotent per attempt. At most ten progress callbacks per run. Cannot select a host or send arbitrary instructions. Queued/accepted is not a host reply.",
        inputSchema: { capability: z.string().max(200), key: z.string().min(1).max(100) },
      }, async ({ capability, key }) => text(supervisor.notifyHost(capability, key)));
    }
    server.registerTool("work_claim", {
      description: "Opt-in contribution workflow: atomically claim one narrow work item. Structured runs: capability only chooses the next gap; optional key renews a claim. Read ONLY the returned key, publish immediately, then claim again. Generic runs require key, title, summary. challenge=true deliberately reviews a completed key. claimed=false is not an error: choose another key or finish your turn if no gaps remain.",
      inputSchema: workClaimSchema,
    }, async (input) => text(supervisor.claimWork(input.capability, input)));
    server.registerTool("contribution_publish", {
      description: "Save partial evidence durably, NOT overall success. Flat fields: capability,key,summary,evidence. Structured runs ALSO require recordJson (explicit JSON-encoded record matching the declared schema). Repeating identical data is idempotent. Conflicting records are retained; resolves must list ALL current IDs for that key. Fix errors once; do not loop. After accepted=true claim the next gap immediately.",
      inputSchema: contributionSchema,
    }, async (input) => text(supervisor.contribute(input.capability, input)));
    server.registerTool("investigation", {
      description: "Peer mode, FLAT arguments: capability, action, key; propose also needs title and summary; conclude needs summary and evidence (string array). claim/release use only capability, action, key. Never wrap in command or send JSON strings. Correct an error once; if retryAllowed=false, stop coordination writes and finish the candidate.",
      inputSchema: investigationToolSchema,
    }, async (input) => peerResponse(supervisor.peerTool("investigation", input)));
    server.registerTool("peer_message", {
      description: "Peer mode, FLAT arguments: capability, key, text, optional to (task ID). No message wrapper or JSON strings. Unique key makes repeated sends idempotent. If retryAllowed=false stop coordination writes, not the task.",
      inputSchema: peerMessageToolSchema,
    }, async (input) => peerResponse(supervisor.peerTool("peer_message", input)));
    server.registerTool("peer_updates", {
      description: "Peer mode: read paged durable updates, findings, inbox and current investigation board. Persist cursor; page while more=true. Pull-based, not push interrupts.",
      inputSchema: { capability: z.string().max(200), after: z.number().int().nonnegative().default(0) },
    }, async ({ capability, after }) => text(supervisor.updates(capability, after)));
    server.registerTool("memory_query", {
      description: "Read task-scoped shared memory using your current attempt capability.",
      inputSchema: { capability: z.string().max(200), query: z.string().max(1000).default(""), after: z.number().int().nonnegative().default(0) },
    }, async ({ capability, query, after }) => text(supervisor.workerMemory(capability, query, after)));
    server.registerTool("memory_publish", {
      description: "Publish an observation/hypothesis with evidence. Cannot declare independent verification.",
      inputSchema: { capability: z.string().max(200), fact: factInputSchema },
    }, async ({ capability, fact }) => text(supervisor.publish(capability, fact)));
    server.registerTool("task_checkpoint", {
      description: "Persist a handoff for recovery. Include completed work, next steps and blockers.",
      inputSchema: { capability: z.string().max(200), checkpoint: checkpointSchema },
    }, async ({ capability, checkpoint }) => text(supervisor.checkpoint(capability, checkpoint)));
    server.registerTool("plan_submit", {
      description: "Commander only: submit your final plan as data, not a JSON Schema. Validation errors are actionable; correct them and call again. Every task requires dependsOn (use [] if independent). After acceptance stop using tools and finish your turn.",
      inputSchema: { capability: z.string().max(200), plan: planSchema },
    }, async ({ capability, plan }) => text(supervisor.submit(capability, "plan", plan)));
    server.registerTool("result_submit", {
      description: "Worker/verifier only: submit your final answer as data. outcome must be success, blocked, or failure; summary and evidence array are required. Correct any validation errors and call again. After acceptance stop using tools and finish your turn.",
      inputSchema: { capability: z.string().max(200), result: resultSchema },
    }, async ({ capability, result }) => text(supervisor.submit(capability, "result", result)));
    return server;
  }
  if (supervisor.bridge.enabled) {
    server.registerTool("host_endpoints", {
      description: "List supported local VS Code Agent Host instances without credentials. Requires administrator access.",
      inputSchema: {},
    }, async () => text(await supervisor.bridge.endpoints()));
    server.registerTool("host_bindings", {
      description: "List registered host targets, IDs, revocation state and expiry for reconnect/recovery. Administrator only; no host credentials are returned.",
      inputSchema: {},
    }, async () => text(supervisor.bridge.bindings()));
    server.registerTool("host_register", {
      description: "Authorise callbacks to an exact existing Copilot Agent Host session/chat for one repository and bounded lifetime. Obtain session/chat identities from the host, never guess. Repeated registration does not extend its lifetime.",
      inputSchema: hostRegisterSchema.shape,
    }, async (input) => text(await supervisor.bridge.register(input)));
    server.registerTool("host_revoke", {
      description: "Revoke a host binding and cancel pending callbacks. Cannot retract messages already accepted or ambiguously sent.",
      inputSchema: { bindingId: z.string().uuid() },
    }, async ({ bindingId }) => text(supervisor.bridge.revoke(bindingId)));
    server.registerTool("host_deliveries", {
      description: "Inspect durable delivery states/errors. delivered means host accepted the callback, not that review succeeded. uncertain messages are never blindly replayed.",
      inputSchema: { bindingId: z.string().uuid() },
    }, async ({ bindingId }) => text(supervisor.bridge.deliveries(bindingId)));
    server.registerTool("host_probe", {
      description: "Queue one explicitly authorised connectivity callback to a registered chat. Runs only after the chat is idle; key deduplicates repeats. Do not schedule probes from callback turns.",
      inputSchema: { bindingId: z.string().uuid(), key: z.string().min(1).max(100) },
    }, async ({ bindingId, key }) => text(supervisor.bridge.enqueue(bindingId, `probe:${key}`, "probe")));
  }
  server.registerTool("run_start", {
    description: "Durably accept a bounded assignment. Host orchestration: YOU inspect requirements/repository, draft dependency-aware host.plan and host.context (architecture/domain knowledge/constraints), set execution=host, mode=code, hostBindingId and explicit budgets. This skips OpenCode planning/verification: YOU independently review pinned candidates using host_review. autoApply and visibleWorkers are opt-in. execution=peers starts equal peers; omitted/staged preserves the original planned DAG. Code mode requires a clean Git root. idempotencyKey prevents duplicate admission.",
    inputSchema: runInputSchema.shape,
  }, async (input) => text(await supervisor.start(input)));
  server.registerTool("run_status", {
    description: "Read run lifecycle, task/agent progress, reported usage, and result paths.",
    inputSchema: { runId: z.string().uuid() },
  }, async ({ runId }) => text(supervisor.status(runId)));
  server.registerTool("run_list", {
    description: "List recently accepted runs, including their IDs and lifecycle state.",
    inputSchema: { limit: z.number().int().min(1).max(100).default(20) },
  }, async ({ limit }) => text(supervisor.store.runs().slice(-limit).map((r) => ({
    id: r.id, goal: r.input.goal, status: r.status, createdAt: r.createdAt, reason: r.reason,
  }))));
  server.registerTool("run_events", {
    description: "Read durable incremental events. Pass the last returned cursor on the next call.",
    inputSchema: { runId: z.string().uuid(), after: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(200).default(100) },
  }, async ({ runId, after, limit }) => {
    const events = supervisor.store.events(runId, after, limit);
    return text({ events, cursor: events.at(-1)?.seq ?? after });
  });
  server.registerTool("run_control", {
    description: "Pause/resume/cancel a run. Retry explicitly acknowledges uncertain/failed attempts and may repeat side effects. Wait for stopping agents before resuming.",
    inputSchema: { runId: z.string().uuid(), action: z.enum(["pause", "resume", "cancel", "retry"]) },
  }, async ({ runId, action }) => text(await supervisor.control(runId, action)));
  server.registerTool("run_result", {
    description: "Get the independently checked result, partial outputs, and integration workspace. Never implies changes were applied to the user's original checkout.",
    inputSchema: { runId: z.string().uuid() },
  }, async ({ runId }) => {
    const status = supervisor.status(runId);
    return text({
      status: status.run.status, result: status.run.result, reason: status.run.reason,
      integrationPath: status.run.input.mode === "code" ? status.run.integrationPath : null,
      patchPath: status.run.patchPath,
      tasks: status.tasks.map((t) => ({ key: t.key, status: t.status, result: t.result, checkpoint: t.checkpoint })),
      patches: status.agents.filter((a) => a.patchPath).map((a) => a.patchPath),
      contributions: status.contributions, progress: status.progress,
      host: status.host,
    });
  });
  server.registerTool("memory_query", {
    description: "Inspect a run's shared facts and evidence without loading entire agent conversations.",
    inputSchema: { runId: z.string().uuid(), query: z.string().max(1000).default(""), after: z.number().int().nonnegative().default(0) },
  }, async ({ runId, query, after }) => text(supervisor.memory(runId, query, after)));
  return server;
}

function authorized(header: string | undefined, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > 1024 * 1024) throw new Error("Request exceeds 1 MiB");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

export async function listenMcp(supervisor: Supervisor, token: string, port: number) {
  let lastTickError: string | null = null;
  const transports = new Set<StreamableHTTPServerTransport>();
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      console.error(JSON.stringify({ level: "error", event: "http.request.failed", error: errorMessage(error) }));
      if (!response.headersSent) response.writeHead(400, { "Content-Type": "application/json" });
      if (!response.writableEnded) response.end(JSON.stringify({ error: "Invalid MCP request" }));
    });
  });
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Neither endpoint is a browser API. Reject browser origins and rebinding hosts.
    const host = request.headers.host;
    if (request.headers.origin || !host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
      response.writeHead(403).end();
      return;
    }
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/health") {
      if (!authorized(request.headers.authorization, token)) { response.writeHead(401).end(); return; }
      response.writeHead(lastTickError ? 503 : 200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ healthy: lastTickError === null, version: "0.1.0", schedulerError: lastTickError }));
      return;
    }
    const worker = path === "/worker-mcp";
    if (path !== "/mcp" && !worker) { response.writeHead(404).end(); return; }
    if (!worker && !authorized(request.headers.authorization, token)) { response.writeHead(401).end(); return; }
    if (request.method !== "POST") { response.writeHead(405, { Allow: "POST" }).end(); return; }
    if (!request.headers["content-type"]?.includes("application/json")) { response.writeHead(415).end(); return; }
    const body = await jsonBody(request);
    // The SDK validates before calling tool callbacks. Count malformed peer writes
    // here too, so reconnecting clients cannot bypass the durable error limit.
    const peerCall = z.object({
      jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]),
      method: z.literal("tools/call"),
      params: z.object({ name: z.enum(["investigation", "peer_message"]), arguments: z.unknown() }),
    }).safeParse(body);
    if (worker && peerCall.success) {
      let rejected;
      try {
        rejected = supervisor.peerTool(peerCall.data.params.name, peerCall.data.params.arguments, true);
      } catch (error) {
        rejected = { isError: true as const, reason: errorMessage(error) };
      }
      if (rejected) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: peerCall.data.id,
          result: { ...text(rejected), isError: true } }));
        return;
      }
    }
    const mcp = createMcp(supervisor, worker);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    transports.add(transport);
    response.on("close", () => {
      transports.delete(transport);
      void mcp.close().catch((error: unknown) => console.error("MCP transport close failed:", errorMessage(error)));
    });
    await mcp.connect(transport);
    await transport.handleRequest(request, response, body);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    setTickError(error: string | null) { lastTickError = error; },
    async close() {
      await Promise.all([...transports].map((transport) => transport.close()));
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
