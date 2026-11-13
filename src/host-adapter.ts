import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { z } from "zod";
import type { Config } from "./config.js";

export const hostTargetSchema = z.object({
  instanceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  session: z.string().regex(/^ahp-session:\/[a-f0-9-]{36}$/),
  chat: z.string().regex(/^ahp-chat:\/[a-f0-9-]{36}$/),
  repository: z.string().min(1),
}).strict();
export type HostTarget = z.infer<typeof hostTargetSchema>;
export type HostEndpoint = { instanceId: string; pid: number; protocolVersion: string };
export interface HostAdapter {
  endpoints(): Promise<HostEndpoint[]>;
  validate(target: HostTarget): Promise<void>;
  deliver(target: HostTarget, turnId: string, message: string, beforeSend: () => void): Promise<"busy" | "delivered">;
  receipt(target: HostTarget, turnId: string): Promise<boolean>;
}

const endpointSchema = z.object({
  schemaVersion: z.literal(2), type: z.literal("editor"),
  instanceId: hostTargetSchema.shape.instanceId,
  pid: z.number().int().positive(),
  protocolVersion: z.literal("1.1.0"),
  connectionToken: z.string().min(1).max(4096),
  endpoint: z.object({ type: z.literal("socket"), path: z.string().min(1) }),
});
type Endpoint = z.infer<typeof endpointSchema>;
const frameSchema = z.object({
  id: z.number().optional(), result: z.unknown().optional(), error: z.unknown().optional(),
  method: z.string().optional(), params: z.unknown().optional(),
});
type Frame = z.infer<typeof frameSchema>;
const turnSchema = z.object({
  id: z.string(),
  message: z.object({ _meta: z.record(z.string(), z.unknown()).optional() }).optional(),
});
const chatSchema = z.object({
  resource: z.string(), status: z.number().int(),
  provider: z.string().optional(),
  activeTurn: turnSchema.nullish(), turns: z.array(turnSchema),
  queuedMessages: z.array(z.object({ id: z.string() })).optional(),
});

// Only this protocol version has been exercised against a real editor.
export class AhpHostAdapter implements HostAdapter {
  constructor(private readonly config: NonNullable<Config["hostBridge"]>) {}

  private async registry(): Promise<Endpoint[]> {
    if (process.platform === "win32" || process.getuid === undefined) {
      throw new Error("Host bridge currently supports owner-authenticated Unix sockets on macOS/Linux only");
    }
    const uid = process.getuid();
    const directory = await lstat(this.config.registryDir);
    if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077)) {
      throw new Error("Host registry must be an owner-only directory, not a symlink");
    }
    const names = await readdir(this.config.registryDir);
    if (names.length > 100) throw new Error("Host registry exceeds 100 entries; inspect stale entries");
    const endpoints: Endpoint[] = [];
    for (const name of names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
      let file;
      try {
        file = await open(join(this.config.registryDir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) || stat.size > 65536) {
          throw new Error("Host registry entry must be an owner-only regular file under 64 KiB");
        }
        let value: unknown;
        try { value = JSON.parse(await file.readFile("utf8")) as unknown; }
        catch { throw new Error("Host registry contains malformed JSON; inspect it locally"); }
        const parsed = endpointSchema.safeParse(value);
        if (!parsed.success) {
          console.error(JSON.stringify({ level: "warn", event: "host.registry.unsupported_entry", name }));
          continue;
        }
        const entry = parsed.data;
        if (!isAbsolute(entry.endpoint.path)) throw new Error("Host socket path must be absolute");
        try { process.kill(entry.pid, 0); }
        catch (error) {
          if (isCode(error, "ESRCH")) continue;
          throw new Error("Cannot verify host process ownership/liveness");
        }
        const socket = await lstat(entry.endpoint.path);
        if (!socket.isSocket() || socket.uid !== uid) throw new Error("Host socket is not owned by the current user");
        endpoints.push(entry);
      } catch (error) {
        if (isCode(error, "ENOENT")) continue; // Registry entries can disappear during editor shutdown.
        throw error;
      } finally { await file?.close(); }
    }
    return endpoints;
  }

  async endpoints(): Promise<HostEndpoint[]> {
    return (await this.registry()).map(({ instanceId, pid, protocolVersion }) => ({ instanceId, pid, protocolVersion }));
  }

  private async connect(target: HostTarget): Promise<AhpConnection> {
    const entries = (await this.registry()).filter((entry) => entry.instanceId === target.instanceId);
    if (entries.length !== 1) throw new Error("Registered host instance is unavailable or ambiguous; register the current editor again");
    const connection = new AhpConnection(entries[0]!, this.config.timeoutMs);
    try { await connection.initialize(); return connection; }
    catch (error) { connection.close(); throw error; }
  }

  private async state(connection: AhpConnection, target: HostTarget) {
    const session = z.object({
      provider: z.literal("copilotcli"), status: z.number().int(),
      workingDirectories: z.array(z.string()), chats: z.array(z.object({ resource: z.string() })),
    }).parse(await connection.snapshot(target.session));
    if (!session.chats.some((chat) => chat.resource === target.chat)) {
      throw new Error("Registered chat does not belong to the registered session");
    }
    if (session.status & 64) throw new Error("Registered host session is archived");
    const repository = await realpath(target.repository);
    let matches = false;
    for (const directory of session.workingDirectories) {
      const url = new URL(directory);
      if (url.protocol === "file:" && await realpath(fileURLToPath(url)) === repository) matches = true;
    }
    if (!matches) throw new Error("Host session workspace does not match the authorised repository");
    const chat = chatSchema.parse(await connection.snapshot(target.chat));
    if (chat.resource !== target.chat) throw new Error("Host returned an unexpected chat");
    if (chat.provider !== undefined && chat.provider !== "copilotcli") throw new Error("Registered chat is not backed by Copilot");
    if (chat.status & 64) throw new Error("Registered host chat is archived");
    return chat;
  }

  async validate(target: HostTarget): Promise<void> {
    const connection = await this.connect(target);
    try { await this.state(connection, target); } finally { connection.close(); }
  }

  async deliver(target: HostTarget, turnId: string, message: string, beforeSend: () => void) {
    const connection = await this.connect(target);
    try {
      const state = await this.state(connection, target);
      if (!(state.status & 1) || state.activeTurn) return "busy" as const;
      beforeSend();
      await connection.dispatch(target.chat, turnId, message);
      return "delivered" as const;
    } finally { connection.close(); }
  }

  async receipt(target: HostTarget, turnId: string): Promise<boolean> {
    const connection = await this.connect(target);
    try {
      const state = await this.state(connection, target);
      return state.queuedMessages?.some((message) => message.id === turnId) === true ||
        [state.activeTurn, ...state.turns].some((turn) =>
          turn?.id === turnId || turn?.message?._meta?.opencodeSwarmCallbackId === turnId);
    } finally { connection.close(); }
  }
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

class AhpConnection {
  private readonly socket: WebSocket;
  private readonly inbox: Frame[] = [];
  private readonly listeners = new Set<() => void>();
  private failed = false;
  private id = 0;
  constructor(private readonly endpoint: Endpoint, private readonly timeoutMs: number) {
    this.socket = new WebSocket(`ws+unix://${endpoint.endpoint.path}:/?tkn=${encodeURIComponent(endpoint.connectionToken)}`, {
      handshakeTimeout: timeoutMs, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false,
    });
    this.socket.on("message", (data) => {
      try {
        this.inbox.push(frameSchema.parse(JSON.parse(data.toString()) as unknown));
        if (this.inbox.length > 2000) this.failed = true;
      } catch { this.failed = true; }
      this.wake();
    });
    // Transport errors may contain the authenticated URL. Never expose their messages.
    this.socket.on("error", () => { this.failed = true; this.wake(); });
    this.socket.on("close", () => { this.failed = true; this.wake(); });
    this.socket.on("open", () => this.wake());
  }
  private wake() { for (const listener of this.listeners) listener(); }
  close() { this.socket.terminate(); }

  private async until<T>(check: () => T | undefined): Promise<T> {
    const deadline = Date.now() + this.timeoutMs;
    while (true) {
      const value = check();
      if (value !== undefined) return value;
      if (this.failed) throw new Error("Host transport closed, rejected authentication, or returned invalid data");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Host request timed out; inspect callback delivery status");
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); this.listeners.delete(done); resolve(); };
        const timer = setTimeout(done, remaining);
        this.listeners.add(done);
      });
    }
  }
  private async request(method: string, params: unknown): Promise<unknown> {
    const id = ++this.id;
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return this.until(() => {
      const index = this.inbox.findIndex((frame) => frame.id === id);
      if (index < 0) return undefined;
      const frame = this.inbox.splice(index, 1)[0]!;
      if (frame.error !== undefined) throw new Error(`Host rejected ${method}; check target and protocol compatibility`);
      return { result: frame.result };
    }).then((frame) => frame.result);
  }
  async initialize() {
    await this.until(() => this.socket.readyState === WebSocket.OPEN ? true : undefined);
    const result = z.object({ protocolVersion: z.literal("1.1.0") }).parse(await this.request("initialize", {
      channel: "ahp-root://", protocolVersions: ["1.1.0"], clientId: randomUUID(),
      clientInfo: { name: "opencode-swarm-mcp", version: "0.1.0" },
    }));
    return result;
  }
  async snapshot(channel: string): Promise<unknown> {
    const response = z.object({ snapshot: z.object({ resource: z.string(), state: z.unknown() }) })
      .parse(await this.request("subscribe", { channel, view: { turns: 50 } }));
    if (response.snapshot.resource !== channel) throw new Error("Host snapshot channel mismatch");
    return response.snapshot.state;
  }
  async dispatch(channel: string, turnId: string, text: string) {
    this.socket.send(JSON.stringify({
      jsonrpc: "2.0", method: "dispatchAction", params: {
        channel, clientSeq: 1, action: {
          // Queue instead of starting a turn directly: a human may send between
          // our idle check and dispatch. Never interrupt their new turn.
          type: "chat/pendingMessageSet", kind: "queued", id: turnId,
          message: { text, origin: { kind: "user" }, _meta: { opencodeSwarmCallbackId: turnId } },
        },
      },
    }));
    await this.until(() => {
      for (const frame of this.inbox) {
        if (frame.method === "action") {
          const parsed = z.object({
            channel: z.string(), action: z.object({
              type: z.string(), id: z.string().optional(), queuedMessageId: z.string().optional(),
            }),
          }).safeParse(frame.params);
          if (parsed.success && parsed.data.channel === channel &&
              ((parsed.data.action.type === "chat/pendingMessageSet" && parsed.data.action.id === turnId) ||
               (parsed.data.action.type === "chat/turnStarted" && parsed.data.action.queuedMessageId === turnId))) return true;
        }
        if (frame.method?.toLowerCase().includes("reject")) throw new Error("Host rejected callback action");
      }
      return undefined;
    });
  }
}
