import { randomUUID } from "node:crypto";
import { activeAttempt, investigationInputSchema, peerMessageSchema, PeerCoordinationError, peerCoordinationErrorLimit } from "./domain.js";
import type { Attempt, Investigation, PeerMessage } from "./domain.js";
import type { Store } from "./store.js";

export class PeerBoard {
  constructor(private readonly store: Store, private readonly leaseMs: number, private readonly now: () => number) {}

  private requirePeer(attempt: Attempt): void {
    if (this.store.run(attempt.runId).input.execution !== "peers") throw new Error("Peer collaboration requires execution=peers");
  }

  private liveOwner(item: Investigation): boolean {
    if (!item.owner || item.leaseUntil <= this.now()) return false;
    const owner = this.store.attempt(item.owner);
    const run = this.store.run(owner.runId);
    return activeAttempt.has(owner.status) && owner.status !== "stopping" &&
      owner.leaseUntil > this.now() && owner.deadline > this.now() &&
      run.status === "running" && run.deadline > this.now() &&
      this.store.task(owner.taskId).attemptCount === owner.generation;
  }

  board(runId: string): Investigation[] {
    return this.store.investigations(runId).map((item) =>
      item.status === "claimed" && !this.liveOwner(item)
        ? { ...item, status: "open", owner: null, leaseUntil: 0 } : item);
  }

  investigate(attempt: Attempt, input: unknown): Investigation {
    this.requirePeer(attempt);
    if (this.store.task(attempt.taskId).role !== "worker") throw new Error("Only peers may change investigations");
    const command = investigationInputSchema.parse(input);
    return this.store.transaction(() => {
      const items = this.board(attempt.runId);
      let item = items.find((i) => i.key === command.key);
      if (command.action === "propose") {
        if (item) {
          if (item.title !== command.title || item.summary !== command.summary) throw new PeerCoordinationError("Investigation key already used; read existing work");
          return item;
        }
        if (items.length >= 100) throw new PeerCoordinationError("Investigation limit reached (100 per run)");
        item = { id: randomUUID(), runId: attempt.runId, key: command.key,
          title: command.title, summary: command.summary, status: "open", owner: null, leaseUntil: 0, evidence: [] };
      } else {
        if (!item) throw new PeerCoordinationError("Investigation not found");
        if (item.status === "done") throw new PeerCoordinationError("Investigation already concluded; propose a new follow-up");
        if (item.owner && item.owner !== attempt.id) throw new PeerCoordinationError("Investigation claimed by another live peer");
        if (command.action === "claim") {
          item.owner = attempt.id;
          item.status = "claimed";
          item.leaseUntil = Math.min(this.now() + this.leaseMs, attempt.deadline);
        } else {
          if (item.owner !== attempt.id) throw new PeerCoordinationError("Claim the investigation before releasing or concluding it");
          item.owner = null;
          item.leaseUntil = 0;
          item.status = command.action === "release" ? "open" : "done";
          if (command.action === "conclude") { item.summary = command.summary; item.evidence = command.evidence; }
        }
      }
      this.store.save("investigations", item);
      this.store.event(attempt.runId, "peer.investigation", { attemptId: attempt.id, action: command.action, investigation: item }, this.now());
      return item;
    });
  }

  message(attempt: Attempt, input: unknown): PeerMessage {
    this.requirePeer(attempt);
    const command = peerMessageSchema.parse(input);
    if (command.to && !this.store.tasks(attempt.runId).some((t) => t.id === command.to)) throw new PeerCoordinationError("Recipient is not a task in this run");
    return this.store.transaction(() => {
      const messages = this.store.messages(attempt.runId);
      const previous = messages.find((m) => m.sender === attempt.id && m.key === command.key);
      if (previous) {
        if (previous.text !== command.text || previous.recipient !== (command.to ?? null)) throw new PeerCoordinationError("Message key already used with different content");
        return previous;
      }
      if (messages.filter((m) => m.sender === attempt.id).length >= 200) throw new PeerCoordinationError("Message limit reached (200 per attempt)");
      const message: PeerMessage = { id: randomUUID(), runId: attempt.runId, sender: attempt.id,
        key: command.key, recipient: command.to ?? null, text: command.text };
      this.store.save("messages", message);
      this.store.event(attempt.runId, "peer.message", message, this.now());
      return message;
    });
  }

  updates(attempt: Attempt, after: number) {
    this.requirePeer(attempt);
    if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid update cursor");
    const page = this.store.events(attempt.runId, after, 50);
    const messages = this.store.messages(attempt.runId);
    const facts = this.store.facts(attempt.runId);
    const updates = page.flatMap((event) => {
      if (event.type === "peer.message") {
        const message = messages.find((m) => m.id === (event.data as PeerMessage).id);
        return message && (!message.recipient || message.recipient === attempt.taskId)
          ? [{ ...event, data: message }] : [];
      }
      if (event.type === "memory.published") {
        const fact = facts.find((f) => f.revision === event.seq);
        return fact ? [{ ...event, data: fact }] : [];
      }
      return [event];
    });
    return { updates, cursor: page.at(-1)?.seq ?? after, more: page.length === 50,
      coordination: { errors: attempt.coordinationErrors ?? 0, errorLimit: peerCoordinationErrorLimit,
        writesDisabled: (attempt.coordinationErrors ?? 0) >= peerCoordinationErrorLimit },
      investigations: this.board(attempt.runId),
      peers: this.store.tasks(attempt.runId).filter((t) => t.role === "worker").map(({ id, key, status }) => ({ id, key, status })),
      phase: this.store.run(attempt.runId).phase };
  }
}
