import { z } from "zod";

export const modelSchema = z.object({
  providerID: z.string().min(1),
  modelID: z.string().min(1),
}).strict();
export type Model = z.infer<typeof modelSchema>;
export const roleSchema = z.enum(["commander", "worker", "verifier"]);
export type Role = z.infer<typeof roleSchema>;
export const terminalRun = new Set(["succeeded", "failed", "cancelled"]);
export const activeAttempt = new Set(["preparing", "dispatching", "running", "awaiting_host", "stopping"]);

export const runInputSchema = z.object({
  idempotencyKey: z.string().min(1).max(200),
  goal: z.string().min(1).max(16000),
  acceptance: z.array(z.string().min(1).max(2000)).min(1).max(30),
  repository: z.string().min(1),
  hostBindingId: z.string().uuid().optional(),
  mode: z.enum(["research", "code"]).default("research"),
  execution: z.enum(["staged", "peers", "host"]).optional(),
  host: z.object({
    plan: z.lazy(() => planSchema),
    context: z.string().max(40000).default(""),
    maxRepairRounds: z.number().int().min(0).max(5).default(2),
    autoApply: z.boolean().default(false),
    visibleWorkers: z.boolean().default(false),
  }).strict().optional(),
  collaboration: z.object({
    roundTokens: z.number().int().min(1000).max(500000).default(100000),
    reservePercent: z.number().int().min(10).max(50).default(25),
    structured: z.object({
      keys: z.array(z.string().min(1).max(500)).min(1).max(100),
      keyField: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
      collection: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
      recordSchema: z.record(z.string(), z.json()),
    }).strict().optional(),
  }).strict().optional(),
  maxAgents: z.number().int().min(1).max(9).default(6),
  minutes: z.number().int().min(1).max(1440).default(120),
  maxTokens: z.number().int().positive().default(2_000_000),
  maxCostUsd: z.number().positive().optional(),
}).strict();
export type RunInput = z.infer<typeof runInputSchema>;

export const planSchema = z.object({
  tasks: z.array(z.object({
    key: z.string().regex(/^[a-z][a-z0-9-]{0,49}$/),
    title: z.string().min(1).max(200),
    instructions: z.string().min(1).max(12000),
    dependsOn: z.array(z.string()).max(32),
    acceptance: z.array(z.string().min(1).max(2000)).min(1).max(20),
    tier: z.enum(["economy", "strong"]).default("economy"),
  }).strict()).min(1).max(32),
}).strict();
export type Plan = z.infer<typeof planSchema>;

export function validatePlan(value: unknown): Plan {
  const plan = planSchema.parse(value);
  const byKey = new Map(plan.tasks.map((t) => [t.key, t]));
  if (byKey.size !== plan.tasks.length) throw new Error("Plan contains duplicate task keys");
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string) => {
    if (visiting.has(key)) throw new Error(`Dependency cycle at ${key}`);
    if (visited.has(key)) return;
    const task = byKey.get(key);
    if (!task) throw new Error(`Unknown dependency: ${key}`);
    visiting.add(key);
    for (const dep of task.dependsOn) visit(dep);
    visiting.delete(key);
    visited.add(key);
  };
  for (const key of byKey.keys()) visit(key);
  return plan;
}

export const factInputSchema = z.object({
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(8000),
  evidence: z.array(z.string().min(1).max(2000)).max(30),
  kind: z.enum(["observation", "hypothesis", "decision", "verified"]),
}).strict();
export type FactInput = z.infer<typeof factInputSchema>;
export const checkpointSchema = z.object({
  summary: z.string().min(1).max(12000),
  completed: z.array(z.string().max(2000)).max(30),
  next: z.array(z.string().max(2000)).max(30),
  blockers: z.array(z.string().max(2000)).max(30),
}).strict();
export type Checkpoint = z.infer<typeof checkpointSchema>;
export const resultSchema = z.object({
  outcome: z.enum(["success", "blocked", "failure"]),
  summary: z.string().min(1).max(16000),
  evidence: z.array(z.string().min(1).max(2000)).max(50),
  facts: z.array(factInputSchema).max(30).default([]),
  checkpoint: checkpointSchema.optional(),
  rejectedKeys: z.array(z.string().min(1).max(500)).min(1).max(100).optional(),
}).strict();
export type AgentResult = z.infer<typeof resultSchema>;

export function agentOutputSchema(role: Role): Record<string, unknown> {
  const { $schema: _schema, ...schema } = z.toJSONSchema(role === "commander" ? planSchema : resultSchema);
  return schema;
}

export type Run = {
  id: string;
  input: RunInput;
  fingerprint: string;
  status: "queued" | "running" | "paused" | "blocked" | "succeeded" | "failed" | "cancelled";
  createdAt: number;
  deadline: number;
  baseCommit: string | null;
  integrationPath: string | null;
  patchPath: string | null;
  phase: "planning" | "working" | "verifying" | "reviewing";
  hostRevision?: number;
  hostCandidateId?: string;
  hostRepairRound?: number;
  reason: string | null;
  result: AgentResult | null;
  candidateAttemptId?: string;
  candidateRound?: number;
  assembledResult?: AgentResult;
  rejectedContributions?: string[];
};
export type Task = {
  id: string;
  runId: string;
  key: string;
  role: Role;
  title: string;
  instructions: string;
  acceptance: string[];
  dependsOn: string[];
  tier: "economy" | "strong";
  status: "queued" | "running" | "succeeded" | "failed";
  attemptCount: number;
  checkpoint: Checkpoint | null;
  result: AgentResult | null;
};
export type Attempt = {
  id: string;
  runId: string;
  taskId: string;
  generation: number;
  status: "preparing" | "dispatching" | "running" | "awaiting_host" | "stopping" | "succeeded" | "failed" | "cancelled";
  stopAction: "cancel" | "retry" | "fail" | null;
  sessionId: string | null;
  workspace: string | null;
  baselineTree: string | null;
  model: Model;
  prompt: string;
  startedAt: number;
  leaseUntil: number;
  deadline: number;
  dispatchAt: number | null;
  idleSince: number | null;
  tokens: number;
  cost: number;
  error: string | null;
  checkpoint: Checkpoint | null;
  result: AgentResult | null;
  patchPath: string | null;
  submission?: Plan | AgentResult;
  outputContract?: "submission";
  toolCalls?: number;
  toolErrors?: number;
  submissionErrors?: number;
  coordinationErrors?: number;
  progressTokens?: number;
  hostRevision?: number;
  hostReadRevision?: number;
  hostQuestionId?: string;
  terminalState?: "requested" | "claimed" | "opened" | "failed";
  terminalClaim?: string;
  terminalError?: string;
};
export type HostQuestion = {
  id: string; runId: string; taskId: string; attemptId: string; key: string;
  text: string; checkpoint: Checkpoint; createdAt: number; deadline: number;
  state: "pending" | "answered" | "acknowledged" | "expired" | "cancelled";
  answer?: string; answeredAt?: number; answerRevision?: number;
  readRevision?: number; acknowledgedAt?: number;
  continuation?: { token: string; state: "dispatching" | "dispatched" | "uncertain"; error?: string };
};
export type HostDirection = {
  id: string; runId: string; key: string; revision: number; text: string;
  mode: "checkpoint" | "interrupt"; createdAt: number;
};
export type HostCandidate = {
  id: string; runId: string; revision: number; round: number; createdAt: number;
  tree: string | null; patchPath: string | null; patchHash: string;
  result: AgentResult;
  decision: "pending" | "accepted" | "rejected";
  evidence: string[]; feedback: string | null;
  reviewFingerprint?: string;
  application: "not-applied" | "applying" | "applied" | "failed";
  applicationError: string | null;
};
export type Contribution = {
  id: string; runId: string; attemptId: string; key: string; summary: string; evidence: string[];
  record: Record<string, z.infer<ReturnType<typeof z.json>>> | null; supersedes: string[]; createdAt: number;
};
export const workClaimSchema = z.object({
  capability: z.string().min(1).max(200), key: z.string().min(1).max(500).optional(),
  title: z.string().min(1).max(200).optional(), summary: z.string().min(1).max(4000).optional(),
  challenge: z.boolean().optional(),
}).strict();
export const contributionSchema = z.object({
  capability: z.string().min(1).max(200), key: z.string().min(1).max(500),
  summary: z.string().min(1).max(4000), evidence: z.array(z.string().min(1).max(2000)).min(1).max(20),
  recordJson: z.string().min(2).max(12000).optional(),
  resolves: z.array(z.string().uuid()).max(20).optional(),
}).strict();
export type Fact = FactInput & {
  id: string;
  runId: string;
  attemptId: string;
  createdAt: number;
  revision: number;
};
export type Event = {
  seq: number;
  runId: string;
  type: string;
  at: number;
  data: unknown;
};

export const investigationInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("propose"), key: z.string().regex(/^[a-z][a-z0-9-]{0,49}$/),
    title: z.string().min(1).max(200), summary: z.string().min(1).max(4000) }).strict(),
  z.object({ action: z.literal("claim"), key: z.string().min(1).max(50) }).strict(),
  z.object({ action: z.literal("release"), key: z.string().min(1).max(50) }).strict(),
  z.object({ action: z.literal("conclude"), key: z.string().min(1).max(50),
    summary: z.string().min(1).max(4000), evidence: z.array(z.string().min(1).max(2000)).min(1).max(20) }).strict(),
]);
export type Investigation = {
  id: string; runId: string; key: string; title: string; summary: string;
  status: "open" | "claimed" | "done"; owner: string | null; leaseUntil: number;
  evidence: string[];
};
export const peerMessageSchema = z.object({
  key: z.string().min(1).max(100),
  to: z.string().uuid().optional(),
  text: z.string().min(1).max(4000),
}).strict();
export const investigationToolSchema = z.object({
  capability: z.string().min(1).max(200),
  action: z.enum(["propose", "claim", "release", "conclude"]),
  key: z.string().min(1).max(50),
  title: z.string().min(1).max(200).optional(),
  summary: z.string().min(1).max(4000).optional(),
  evidence: z.array(z.string().min(1).max(2000)).min(1).max(20).optional(),
}).strict();
export const peerMessageToolSchema = peerMessageSchema.extend({
  capability: z.string().min(1).max(200),
}).strict();
export const peerCoordinationErrorLimit = 2;
export class PeerCoordinationError extends Error {}
export type PeerMessage = {
  id: string; runId: string; sender: string; recipient: string | null; key: string; text: string;
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseAgentJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
  return JSON.parse(fenced?.[1] ?? trimmed) as unknown;
}
