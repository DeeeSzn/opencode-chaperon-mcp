import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Attempt, Contribution, Event, Fact, FactInput, HostCandidate, HostDirection, HostQuestion, Investigation, PeerMessage, Run, Task } from "./domain.js";
import type { HostBinding, HostDelivery } from "./host-bridge.js";
import type { Interaction } from "./conversation.js";

type Entity = Run | Task | Attempt | Fact | Investigation | PeerMessage | Contribution | HostBinding | HostDelivery | HostCandidate | HostDirection | HostQuestion;
type Table = "runs" | "tasks" | "attempts" | "facts" | "investigations" | "messages" | "contributions" | "host_bindings" | "host_deliveries" | "host_candidates" | "host_directions" | "host_questions";

export class Store {
  private readonly db: DatabaseSync;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "swarm.db"));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS facts (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS investigations (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS contributions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS host_bindings (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS host_deliveries (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS host_candidates (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS host_directions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS host_questions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
        type TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_run_seq ON events(run_id, seq);
      CREATE TABLE IF NOT EXISTS interactions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        run_id TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS interactions_run_seq ON interactions(run_id, seq);
      CREATE TABLE IF NOT EXISTS interaction_revisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, run_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS interaction_revisions_run_seq ON interaction_revisions(run_id, seq);
      INSERT INTO interaction_revisions(id,run_id)
        SELECT id,run_id FROM interactions
        WHERE id NOT IN (SELECT id FROM interaction_revisions) ORDER BY seq;
      CREATE TRIGGER IF NOT EXISTS interaction_insert_revision AFTER INSERT ON interactions
        BEGIN INSERT INTO interaction_revisions(id,run_id) VALUES (NEW.id,NEW.run_id); END;
      CREATE TRIGGER IF NOT EXISTS interaction_update_revision AFTER UPDATE ON interactions
        WHEN OLD.body != NEW.body
        BEGIN INSERT INTO interaction_revisions(id,run_id) VALUES (NEW.id,NEW.run_id); END;
    `);
    const version = this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    if (version && version.value !== "1") throw new Error("Unsupported database schema version");
    this.db.prepare("INSERT OR IGNORE INTO meta VALUES ('schema_version','1')").run();
  }

  close(): void { this.db.close(); }

  interaction(value: Interaction): void {
    this.db.prepare(`INSERT INTO interactions(id,run_id,body) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body
      WHERE json_extract(interactions.body,'$.kind') IN ('session-text','tool-activity')
        AND json_extract(excluded.body,'$.kind')=json_extract(interactions.body,'$.kind')`)
      .run(value.id, value.runId, JSON.stringify(value));
  }
  interactions(runId: string): Interaction[] {
    this.run(runId);
    return this.db.prepare("SELECT body FROM interactions WHERE run_id=? ORDER BY seq").all(runId)
      .map((row) => JSON.parse(String(row.body)) as Interaction);
  }
  interactionPage(runId: string, after: number, limit: number) {
    this.run(runId);
    const rows = this.db.prepare(`SELECT r.seq,i.body FROM interaction_revisions r
      JOIN interactions i ON i.id=r.id WHERE r.run_id=? AND r.seq>? ORDER BY r.seq LIMIT ?`)
      .all(runId, after, limit + 1);
    const page = rows.slice(0, limit).map((row) => ({
      seq: Number(row.seq), interaction: JSON.parse(String(row.body)) as Interaction,
    }));
    return { entries: page, cursor: page.at(-1)?.seq ?? after, hasMore: rows.length > limit };
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private get<T extends Entity>(table: Table, id: string): T {
    const row = this.db.prepare(`SELECT body FROM ${table} WHERE id=?`).get(id);
    if (!row) throw new Error(`${table}: ${id} not found`);
    return JSON.parse(String(row.body)) as T;
  }
  private list<T extends Entity>(table: Table): T[] {
    return this.db.prepare(`SELECT body FROM ${table} ORDER BY rowid`).all()
      .map((row) => JSON.parse(String(row.body)) as T);
  }
  save(table: Table, value: Entity): void {
    this.db.prepare(`INSERT INTO ${table} (id,body) VALUES (?,?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id, JSON.stringify(value));
  }
  run(id: string): Run { return this.get("runs", id); }
  task(id: string): Task { return this.get("tasks", id); }
  attempt(id: string): Attempt { return this.get("attempts", id); }
  runs(): Run[] { return this.list("runs"); }
  hostCandidate(id: string): HostCandidate { return this.get("host_candidates", id); }
  hostCandidates(runId: string): HostCandidate[] {
    return this.list<HostCandidate>("host_candidates").filter((c) => c.runId === runId);
  }
  hostDirections(runId: string): HostDirection[] {
    return this.list<HostDirection>("host_directions").filter((d) => d.runId === runId);
  }
  hostQuestion(id: string): HostQuestion { return this.get("host_questions", id); }
  hostQuestions(runId: string): HostQuestion[] {
    return this.list<HostQuestion>("host_questions").filter((q) => q.runId === runId);
  }
  hostBinding(id: string): HostBinding { return this.get("host_bindings", id); }
  hostBindings(): HostBinding[] { return this.list("host_bindings"); }
  hostDeliveries(bindingId?: string): HostDelivery[] {
    return this.list<HostDelivery>("host_deliveries").filter((delivery) => !bindingId || delivery.bindingId === bindingId);
  }
  tasks(runId: string): Task[] { return this.list<Task>("tasks").filter((t) => t.runId === runId); }
  attempts(runId?: string): Attempt[] {
    return this.list<Attempt>("attempts").filter((a) => !runId || a.runId === runId);
  }
  facts(runId: string): Fact[] { return this.list<Fact>("facts").filter((f) => f.runId === runId); }
  investigations(runId: string): Investigation[] {
    return this.list<Investigation>("investigations").filter((i) => i.runId === runId);
  }
  messages(runId: string): PeerMessage[] {
    return this.list<PeerMessage>("messages").filter((m) => m.runId === runId);
  }
  contributions(runId: string): Contribution[] {
    return this.list<Contribution>("contributions").filter((c) => c.runId === runId);
  }

  event(runId: string, type: string, data: unknown, at = Date.now()): number {
    const result = this.db.prepare("INSERT INTO events(run_id,type,at,data) VALUES (?,?,?,?)")
      .run(runId, type, at, JSON.stringify(data));
    return Number(result.lastInsertRowid);
  }
  events(runId: string, after = 0, limit = 100): Event[] {
    this.run(runId);
    return this.db.prepare("SELECT * FROM events WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?")
      .all(runId, after, Math.min(limit, 200)).map((row) => ({
        seq: Number(row.seq), runId: String(row.run_id), type: String(row.type),
        at: Number(row.at), data: JSON.parse(String(row.data)) as unknown,
      }));
  }
  publish(attempt: Attempt, input: FactInput): Fact {
    const id = randomUUID();
    const revision = this.event(attempt.runId, "memory.published", { factId: id, attemptId: attempt.id });
    const fact: Fact = {
      ...input, id, runId: attempt.runId, attemptId: attempt.id, createdAt: Date.now(), revision,
    };
    this.save("facts", fact);
    return fact;
  }
}
