import { z } from "zod";
import type { Model, Role } from "./domain.js";
import type { Config } from "./config.js";

export type Observation = {
  state: "busy" | "idle" | "blocked";
  admitted: boolean;
  finalText: string | null;
  error: string | null;
  retryable?: boolean;
  tokens: number;
  cost: number;
  toolCalls?: number;
  toolErrors?: number;
  submissionErrors?: number;
  continuationIds?: string[];
  messages?: { id: string; sender: "host" | "worker"; at: number; text: string }[];
  activity?: { id: string; at: number; tool: string; status: string }[];
};
export interface Runtime {
  health(): Promise<{ version: string }>;
  create(workspace: string, title: string, role: Role, code: boolean): Promise<string>;
  preflight(workspace: string): Promise<void>;
  dispatch(workspace: string, sessionId: string, prompt: string, model: Model, role: Role): Promise<void>;
  inspect(workspace: string, sessionId: string): Promise<Observation>;
  abort(workspace: string, sessionId: string): Promise<void>;
}

const messageSchema = z.object({
  info: z.object({
    id: z.string(),
    role: z.enum(["user", "assistant"]),
    time: z.object({ created: z.number(), completed: z.number().optional() }),
    error: z.unknown().optional(),
    finish: z.string().optional(),
    cost: z.number().nonnegative().optional(),
    tokens: z.object({
      input: z.number().nonnegative(),
      output: z.number().nonnegative(),
      reasoning: z.number().nonnegative().optional(),
      cache: z.object({ read: z.number().nonnegative(), write: z.number().nonnegative() }).optional(),
    }).optional(),
  }),
  parts: z.array(z.object({
    id: z.string().optional(),
    type: z.string(),
    text: z.string().optional(),
    tool: z.string().optional(),
    state: z.object({ status: z.string() }).optional(),
  })),
});

export class OpenCodeRuntime implements Runtime {
  constructor(private readonly config: Config["opencode"], private readonly sharedTools = true) {}

  async resolveModels(models: Config["models"], workspace: string): Promise<Config["models"]> {
    const catalog = z.object({
      all: z.array(z.object({ id: z.string(), models: z.record(z.string(), z.unknown()) })),
      connected: z.array(z.string()), default: z.record(z.string(), z.string()),
    }).parse(await this.request("/provider", workspace));
    const resolved = { ...models };
    let defaultModel: Model | undefined;
    if (Object.values(models).some((m) => m.providerID === "auto")) {
      const settings = z.object({ model: z.string().optional() }).parse(await this.request("/config", workspace));
      if (settings.model) {
        const separator = settings.model.indexOf("/");
        if (separator <= 0) throw new Error("OpenCode default model must use provider/model format");
        defaultModel = { providerID: settings.model.slice(0, separator), modelID: settings.model.slice(separator + 1) };
      } else {
        if (catalog.connected.length !== 1) {
          throw new Error(`Automatic model routing is ambiguous: connected providers [${catalog.connected.join(", ")}]. Set OpenCode's model or explicit swarm models; no billing provider was selected.`);
        }
        const providerID = catalog.connected[0]!;
        const modelID = catalog.default[providerID];
        if (!modelID) throw new Error(`No default model for ${providerID}; configure an explicit model`);
        defaultModel = { providerID, modelID };
      }
    }
    for (const role of ["commander", "worker", "verifier", "strong"] as const) {
      const model = models[role].providerID === "auto" ? defaultModel! : models[role];
      if (!catalog.connected.includes(model.providerID)) throw new Error(`Swarm ${role} provider ${model.providerID} is not connected; configure authentication or select your subscription provider`);
      if (!catalog.all.find((p) => p.id === model.providerID)?.models[model.modelID]) {
        throw new Error(`Swarm ${role} model ${model.providerID}/${model.modelID} is not in the runtime catalog`);
      }
      resolved[role] = model;
    }
    return resolved;
  }

  private async request(path: string, workspace?: string, method = "GET", body?: unknown): Promise<unknown> {
    const url = new URL(path, this.config.url);
    if (workspace) url.searchParams.set("directory", workspace);
    const headers: Record<string, string> = { Accept: "application/json" };
    const password = process.env[this.config.passwordEnv];
    if (password) {
      headers.Authorization = `Basic ${Buffer.from(`${this.config.username}:${password}`).toString("base64")}`;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const started = Date.now();
    try {
      const response = await fetch(url, {
        method, headers, signal: AbortSignal.timeout(this.config.timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        throw new Error(`OpenCode ${method} ${path}: HTTP ${response.status}`);
      }
      if (response.status === 204) return null;
      if (!response.headers.get("content-type")?.includes("application/json")) {
        throw new Error(`OpenCode ${path}: expected JSON; check server/API version`);
      }
      return await response.json() as unknown;
    } catch (error) {
      // Include request identity, never response bodies, prompts, URLs or credentials.
      const kind = error instanceof Error ? error.name : "UnknownError";
      const detail = error instanceof Error && error.message.startsWith("OpenCode ") ? `: ${error.message}` : "";
      throw new Error(`OpenCode ${method} ${path} failed after ${Date.now() - started}ms (${kind}, timeout ${this.config.timeoutMs}ms)${detail}`);
    }
  }

  async health(): Promise<{ version: string }> {
    const data = z.object({ healthy: z.literal(true), version: z.string() })
      .parse(await this.request("/global/health"));
    if (data.version !== this.config.expectedVersion) {
      throw new Error(`OpenCode version ${data.version} does not match configured ${this.config.expectedVersion}`);
    }
    return { version: data.version };
  }

  async create(workspace: string, title: string, role: Role, code: boolean): Promise<string> {
    const agents = z.array(z.object({ name: z.string() })).parse(await this.request("/agent", workspace));
    if (!agents.some((agent) => agent.name === this.config.agents[role])) {
      throw new Error(`OpenCode agent ${this.config.agents[role]} is not configured; use the dedicated worker runtime`);
    }
    const writable = code && role === "worker";
    const permission = [
      { permission: "*", pattern: "*", action: "deny" },
      ...["read", "glob", "grep", "list", "lsp", "webfetch", "websearch",
        ...(this.sharedTools ? [
        "swarm_memory_memory_query", "swarm_memory_memory_publish", "swarm_memory_task_checkpoint",
        "swarm_memory_investigation", "swarm_memory_peer_message", "swarm_memory_peer_updates",
        "swarm_memory_work_claim", "swarm_memory_contribution_publish",
        "swarm_memory_host_notify",
        "swarm_memory_host_updates", "swarm_memory_host_ack",
        "swarm_memory_host_question",
        "swarm_memory_plan_submit", "swarm_memory_result_submit"] : [])]
        .map((name) => ({ permission: name, pattern: "*", action: "allow" })),
      ...(!this.sharedTools ? [{ permission: "swarm_memory_*", pattern: "*", action: "deny" }] : []),
      ...(writable ? ["edit", "write", "apply_patch", "bash"].map((name) => ({
        permission: name, pattern: "*", action: "allow",
      })) : []),
      ...(code && role === "verifier" ? [{ permission: "bash", pattern: "*", action: "allow" }] : []),
      // Specific denies follow generic allows. The OS must provide real sandboxing.
      { permission: "bash", pattern: "git push*", action: "deny" },
      { permission: "bash", pattern: "git commit*", action: "deny" },
      { permission: "task", pattern: "*", action: "deny" },
      { permission: "external_directory", pattern: "*", action: "deny" },
      { permission: "question", pattern: "*", action: "deny" },
    ];
    const result = await this.request("/session", workspace, "POST", {
      title, agent: this.config.agents[role], permission,
    });
    return z.object({ id: z.string().regex(/^[A-Za-z0-9_-]+$/) }).parse(result).id;
  }

  async preflight(workspace: string): Promise<void> {
    const statusSchema = z.record(z.string(), z.object({ status: z.string() }));
    let mcp = statusSchema.parse(await this.request("/mcp", workspace));
    const unexpected = Object.entries(mcp).filter(([name, value]) => name !== "swarm_memory" && value.status !== "disabled");
    if (unexpected.length) throw new Error(`Worker runtime has enabled unrelated MCP servers: ${unexpected.map(([name]) => name).join(", ")}; restart the managed runtime to refresh worker overrides`);
    if (!mcp.swarm_memory) throw new Error("OpenCode has no swarm_memory MCP configuration");
    if (mcp.swarm_memory.status !== "connected") {
      await this.request("/mcp/swarm_memory/connect", workspace, "POST");
      mcp = statusSchema.parse(await this.request("/mcp", workspace));
      if (mcp.swarm_memory?.status !== "connected") throw new Error("OpenCode cannot connect to swarm_memory MCP");
    }
  }

  async dispatch(workspace: string, sessionId: string, prompt: string, model: Model, role: Role): Promise<void> {
    await this.request(`/session/${encodeURIComponent(sessionId)}/prompt_async`, workspace, "POST", {
      model, agent: this.config.agents[role], parts: [{ type: "text", text: prompt }],
    });
  }

  async inspect(workspace: string, sessionId: string): Promise<Observation> {
    const [statusValue, messagesValue, permissionsValue, questionsValue] = await Promise.all([
      this.request("/session/status", workspace),
      this.request(`/session/${encodeURIComponent(sessionId)}/message`, workspace),
      this.request("/permission", workspace),
      this.request("/question", workspace),
    ]);
    const statuses = z.record(z.string(), z.object({ type: z.enum(["idle", "busy", "retry"]) })).parse(statusValue);
    const messages = z.array(messageSchema).parse(messagesValue);
    const pending = z.array(z.object({ sessionID: z.string() }));
    const blocked = [...pending.parse(permissionsValue), ...pending.parse(questionsValue)]
      .some((item) => item.sessionID === sessionId);
    const assistants = messages.filter((m) => m.info.role === "assistant");
    const tools = messages.flatMap((m) => m.parts).filter((p) => p.type === "tool");
    const failedTools = tools.filter((p) => p.state?.status === "error");
    const lastUserIndex = messages.findLastIndex((m) => m.info.role === "user");
    const last = messages.slice(lastUserIndex + 1).filter((m) => m.info.role === "assistant").at(-1);
    const finished = last?.info.time.completed !== undefined &&
      !!last.info.finish && !["tool-calls", "unknown"].includes(last.info.finish);
    const state = statuses[sessionId]?.type;
    const providerError = z.object({
      name: z.string().optional(),
      data: z.object({ statusCode: z.number().optional(), isRetryable: z.boolean().optional() }).optional(),
    }).safeParse(last?.info.error);
    const status = providerError.success ? providerError.data.data?.statusCode : undefined;
    const nonRetryable = providerError.success && (providerError.data.data?.isRetryable === false ||
      (status !== undefined && [400, 401, 402, 403, 404, 422].includes(status)));
    const guidance = status === 402 ? "insufficient provider credits or excessive requested output tokens; check that swarm models use your intended subscription"
      : status === 401 || status === 403 ? "check provider authentication and model access"
      : status === 404 ? "check configured provider/model ID" : "inspect the saved session locally";
    return {
      state: blocked ? "blocked" : state === "busy" || state === "retry" ? "busy" : "idle",
      admitted: messages.some((m) => m.info.role === "user"),
      activity: messages.flatMap((m) => m.parts.flatMap((p, index) =>
        p.type === "tool" ? [{
          id: p.id ?? `${m.info.id}:${index}`, at: m.info.time.created,
          tool: /^[a-zA-Z0-9_.:-]{1,120}$/.test(p.tool ?? "") ? p.tool! : "unknown-tool",
          status: ["pending", "running", "completed", "error"].includes(p.state?.status ?? "")
            ? p.state!.status : "unknown",
        }] : [])),
      messages: messages.map<{ id: string; sender: "host" | "worker"; at: number; text: string }>((m) => ({
        id: m.info.id, sender: m.info.role === "user" ? "host" : "worker",
        at: m.info.time.created, text: m.parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n"),
      })).filter((m) => m.text.length > 0),
      continuationIds: messages.filter((m) => m.info.role === "user").flatMap((m) =>
        m.parts.flatMap((p) => p.type === "text"
          ? /^HOST QUESTION CONTINUATION: ([a-f0-9-]{36})\./.exec(p.text ?? "")?.slice(1) ?? []
          : [])),
      finalText: finished && last ? last.parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n") : null,
      error: last?.info.error ? `OpenCode assistant error${status === undefined ? "" : ` HTTP ${status}`}: ${guidance}` : null,
      retryable: !nonRetryable,
      tokens: assistants.reduce((sum, m) => sum + (m.info.tokens
        ? m.info.tokens.input + m.info.tokens.output + (m.info.tokens.reasoning ?? 0) +
          (m.info.tokens.cache?.read ?? 0) + (m.info.tokens.cache?.write ?? 0) : 0), 0),
      cost: assistants.reduce((sum, m) => sum + (m.info.cost ?? 0), 0),
      toolCalls: tools.length,
      toolErrors: failedTools.length,
      submissionErrors: failedTools.filter((p) => /^swarm_memory_(plan|result)_submit$/.test(p.tool ?? "")).length,
    };
  }

  async abort(workspace: string, sessionId: string): Promise<void> {
    await this.request(`/session/${encodeURIComponent(sessionId)}/abort`, workspace, "POST");
  }
}
