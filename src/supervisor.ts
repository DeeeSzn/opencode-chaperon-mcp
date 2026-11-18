import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Config } from "./config.js";
import { canonicalRepository } from "./config.js";
import {
  activeAttempt, checkpointSchema, errorMessage, factInputSchema, parseAgentJson,
  resultSchema, runInputSchema, terminalRun, validatePlan,
  investigationInputSchema, investigationToolSchema, peerMessageToolSchema, PeerCoordinationError, peerCoordinationErrorLimit,
} from "./domain.js";
import type { AgentResult, Attempt, Checkpoint, Fact, HostCandidate, HostDirection, HostQuestion, Run, Task } from "./domain.js";
import { assignmentPrompt } from "./prompts.js";
import { Store } from "./store.js";
import type { Observation, Runtime } from "./runtime.js";
import type { Workspaces } from "./workspaces.js";
import { PeerBoard } from "./peers.js";
import { Contributions, validateCollaboration } from "./contributions.js";
import { HostBridge } from "./host-bridge.js";
import { AhpHostAdapter, type HostAdapter } from "./host-adapter.js";
import { hostDirectionSchema, hostQuestionSchema, hostReplySchema, hostReviewSchema } from "./host-control.js";
import { redactDialogue, type Interaction } from "./conversation.js";

export class Supervisor {
  private queue: Promise<void> = Promise.resolve();
  readonly peers: PeerBoard;
  readonly contributions: Contributions;
  readonly bridge: HostBridge;
  constructor(
    readonly store: Store,
    readonly config: Config,
    private readonly runtime: Runtime,
    private readonly workspaces: Workspaces,
    private readonly secret: string,
    private readonly now: () => number = Date.now,
    hostAdapter?: HostAdapter,
  ) {
    this.peers = new PeerBoard(store, config.leaseMs, now);
    this.contributions = new Contributions(store, now);
    this.bridge = new HostBridge(store, config, hostAdapter ??
      (config.hostBridge ? new AhpHostAdapter(config.hostBridge) : undefined), now);
  }

  notifyHost(capability: string, key: string) {
    const attempt = this.authorized(capability);
    const run = this.store.run(attempt.runId);
    if (!run.input.hostBindingId) throw new Error("This run has no registered host callback");
    return this.bridge.enqueue(run.input.hostBindingId, `progress:${attempt.id}:${key}`, "progress", run.id);
  }

  private dialogue(runId: string, id: string, sender: Interaction["sender"], kind: string,
    text: string, attemptId: string | null = null, at = this.now()): void {
    this.store.interaction({ id, runId, attemptId, sender, kind, at,
      text: redactDialogue(text, [this.secret, process.env[this.config.opencode.passwordEnv] ?? ""]) });
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await fn(); } finally { release(); }
  }

  async start(input: unknown): Promise<Run> {
    // Admission has no network awaits and commits independently of scheduler ticks.
    const parsed = runInputSchema.parse(input);
    if (parsed.execution === "host") {
      if (!parsed.host || !parsed.hostBindingId) throw new Error("Host mode requires host.plan and hostBindingId");
      validatePlan(parsed.host.plan);
      if (parsed.host.plan.tasks.some((task) => task.key === "plan" || task.key.startsWith("host-"))) {
        throw new Error("Reserved host task key");
      }
      if (parsed.collaboration) throw new Error("Host mode does not support peer collaboration");
      if (parsed.host.autoApply && parsed.mode !== "code") throw new Error("autoApply requires code mode");
    } else if (parsed.host) throw new Error("host settings require execution=host");
    validateCollaboration({ input: parsed });
    parsed.repository = canonicalRepository(parsed.repository, this.config);
    const fingerprint = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
    const existing = this.store.runs().find((r) => r.input.idempotencyKey === parsed.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("Idempotency key already used with different input");
      return existing;
    }
    if (parsed.hostBindingId) this.bridge.binding(parsed.hostBindingId, parsed.repository);
    const run: Run = {
      id: randomUUID(), input: parsed, fingerprint, status: "queued", createdAt: this.now(),
      deadline: this.now() + parsed.minutes * 60000,
      baseCommit: null, integrationPath: null, patchPath: null,
      phase: parsed.execution === "peers" || parsed.execution === "host" ? "working" : "planning", reason: null, result: null,
      ...(parsed.execution === "host" ? { hostRevision: 0, hostRepairRound: 0 } : {}),
    };
    this.store.transaction(() => {
      this.store.save("runs", run);
      if (parsed.execution === "host" && parsed.host) {
        for (const task of parsed.host.plan.tasks) this.store.save("tasks", this.newTask(run,
          task.key, "worker", task.title, task.instructions, task.dependsOn, task.acceptance, task.tier));
      } else if (parsed.execution === "peers") {
        for (let i = 0; i < parsed.maxAgents; i++) this.store.save("tasks", this.newTask(run,
          `peer-${i + 1}`, "worker", `Peer ${i + 1}`,
          "Work toward the shared objective. Choose useful investigations dynamically using the shared board; no fixed specialty.",
          [], parsed.acceptance, "economy"));
      } else this.store.save("tasks", this.newTask(run, "plan", "commander", "Plan the task",
        "Create a dependency-aware plan satisfying the goal and acceptance criteria.", [], parsed.acceptance, "strong"));
      this.store.event(run.id, "run.accepted", { maxAgents: parsed.maxAgents }, this.now());
      this.dialogue(run.id, `assignment:${run.id}`, "host", "assignment", JSON.stringify(parsed));
    });
    return run;
  }

  private newTask(run: Run, key: string, role: Task["role"], title: string, instructions: string,
    dependsOn: string[], acceptance: string[], tier: Task["tier"]): Task {
    return {
      id: randomUUID(), runId: run.id, key, role, title, instructions, dependsOn, acceptance, tier,
      status: "queued", attemptCount: 0, checkpoint: null, result: null,
    };
  }

  status(runId: string) {
    const run = this.store.run(runId);
    const attempts = this.store.attempts(runId);
    return {
      run, tasks: this.store.tasks(runId),
      agents: attempts.map(({ prompt: _prompt, ...a }) => a),
      usage: {
        tokens: attempts.reduce((sum, a) => sum + a.tokens, 0),
        costUsd: attempts.reduce((sum, a) => sum + a.cost, 0),
      },
      activeAgents: attempts.filter((a) => activeAttempt.has(a.status)).length,
      memoryRevision: this.store.facts(runId).at(-1)?.revision ?? 0,
      investigations: run.input.execution === "peers" ? this.peers.board(runId) : [],
      contributions: run.input.collaboration ? this.contributions.active(run) : [],
      progress: run.input.collaboration ? this.contributions.progress(run) : null,
      host: run.input.execution === "host" ? {
        revision: run.hostRevision ?? 0,
        directions: this.store.hostDirections(runId).map(({ id, key, revision, mode, createdAt }) => ({ id, key, revision, mode, createdAt })),
        candidates: this.store.hostCandidates(runId).map(({ result: _result, ...candidate }) => candidate),
        questions: this.store.hostQuestions(runId),
      } : null,
    };
  }

  private boundRun(runId: string, bindingId: string): Run {
    const run = this.store.run(runId);
    if (run.input.execution !== "host" || run.input.hostBindingId !== bindingId) throw new Error("Host assignment binding mismatch");
    this.bridge.binding(bindingId, run.input.repository);
    return run;
  }

  viewerRuns(bindingId: string) {
    const binding = this.bridge.binding(bindingId);
    return this.store.runs().filter((run) => run.input.hostBindingId === bindingId &&
      run.input.repository === binding.repository).slice(-50).reverse().map((run) => this.viewerSummary(run));
  }

  private viewerSummary(run: Run) {
    const status = this.status(run.id);
    const clean = (value: string) => redactDialogue(value,
      [this.secret, process.env[this.config.opencode.passwordEnv] ?? ""]);
    return {
      id: run.id, goal: clean(run.input.goal), status: run.status, phase: run.phase,
      reason: run.reason ? clean(run.reason) : null, createdAt: run.createdAt,
      activeAgents: status.activeAgents, usage: status.usage,
      pendingQuestions: this.store.hostQuestions(run.id).filter((q) => q.state === "pending").length,
      revision: status.host?.revision ?? null, discussion: null,
      workers: status.agents.map((a) => ({
        id: a.id, status: a.status, terminalState: a.terminalState ?? null,
        toolCalls: a.toolCalls ?? 0, toolErrors: a.toolErrors ?? 0,
      })),
      tasks: status.tasks.map((task) => ({ id: task.id, title: clean(task.title), status: task.status })),
    };
  }

  viewerFeed(bindingId: string, runId: string, after: number, eventAfter: number, limit: number) {
    const binding = this.bridge.binding(bindingId);
    const run = this.store.run(runId);
    if (run.input.hostBindingId !== bindingId || run.input.repository !== binding.repository) {
      throw new Error("Viewer assignment binding mismatch");
    }
    const page = this.store.interactionPage(runId, after, limit);
    const events = this.store.events(runId, eventAfter, limit + 1);
    const selected = events.slice(0, limit);
    return {
      run: this.viewerSummary(run), ...page,
      entries: page.entries.map((entry) => ({ ...entry,
        trust: entry.interaction.sender === "worker" ? "untrusted-worker-evidence" : "recorded-exchange",
        interaction: {
          ...entry.interaction, text: redactDialogue(entry.interaction.text,
            [this.secret, process.env[this.config.opencode.passwordEnv] ?? ""]),
        } })),
      events: selected.map(({ seq, type, at }) => ({ seq, type, at })),
      eventCursor: selected.at(-1)?.seq ?? eventAfter, eventsHaveMore: events.length > limit,
    };
  }

  hostRebind(runId: string, previousBindingId: string, bindingId: string): Run {
    const run = this.store.run(runId);
    if (run.input.execution !== "host") throw new Error("Not a host-managed assignment");
    this.bridge.binding(bindingId, run.input.repository);
    if (run.input.hostBindingId === bindingId) return run;
    if (run.input.hostBindingId !== previousBindingId) throw new Error("Host binding changed; inspect current assignment");
    this.store.transaction(() => {
      run.input.hostBindingId = bindingId;
      this.store.save("runs", run);
      for (const delivery of this.store.hostDeliveries(previousBindingId).filter((delivery) =>
        delivery.runId === runId && delivery.state === "pending")) {
        delivery.state = "cancelled";
        delivery.updatedAt = this.now();
        this.store.save("host_deliveries", delivery);
      }
      this.store.event(runId, "host.rebound", { previousBindingId, bindingId }, this.now());
    });
    return run;
  }

  hostUpdates(capability: string) {
    const attempt = this.authorized(capability);
    const run = this.store.run(attempt.runId);
    if (run.input.execution !== "host") throw new Error("Not a host-managed assignment");
    attempt.hostReadRevision = run.hostRevision ?? 0;
    const questions = this.store.hostQuestions(run.id).filter((q) => q.attemptId === attempt.id);
    this.store.transaction(() => {
      this.store.save("attempts", attempt);
      for (const question of questions.filter((q) => q.state === "answered")) {
        question.readRevision = run.hostRevision ?? 0;
        this.store.save("host_questions", question);
      }
    });
    return {
      revision: run.hostRevision ?? 0, acknowledgedRevision: attempt.hostRevision ?? 0,
      directions: this.store.hostDirections(run.id).filter((direction) => direction.revision > (attempt.hostRevision ?? -1)),
      questions,
    };
  }

  hostAcknowledge(capability: string, revision: number) {
    const attempt = this.authorized(capability);
    const run = this.store.run(attempt.runId);
    if (run.input.execution !== "host" || revision !== (run.hostRevision ?? 0) || attempt.hostReadRevision !== revision) {
      throw new Error("Read the current host updates before acknowledging their exact revision");
    }
    if (this.store.hostQuestions(run.id).some((q) => q.attemptId === attempt.id &&
      ["pending", "answered"].includes(q.state) && this.now() >= q.deadline)) {
      throw new Error("Host question deadline exceeded; acknowledgement cannot revive it");
    }
    if (attempt.hostRevision === revision) return { acknowledged: true, revision };
    attempt.hostRevision = revision;
    this.store.transaction(() => {
      this.store.save("attempts", attempt);
      for (const question of this.store.hostQuestions(run.id).filter((q) =>
        q.attemptId === attempt.id && q.state === "answered" && q.readRevision === revision)) {
        question.state = "acknowledged";
        question.acknowledgedAt = this.now();
        this.store.save("host_questions", question);
        this.store.event(run.id, "host.question_acknowledged", { questionId: question.id, attemptId: attempt.id }, this.now());
      }
      this.store.event(run.id, "host.direction_acknowledged", { attemptId: attempt.id, revision }, this.now());
    });
    return { acknowledged: true, revision };
  }

  hostQuestion(input: unknown): HostQuestion {
    const parsed = hostQuestionSchema.parse(input);
    const attempt = this.authorized(parsed.capability);
    const run = this.store.run(attempt.runId);
    if (run.input.execution !== "host" || run.phase !== "working") throw new Error("Questions require active host-managed work");
    const questions = this.store.hostQuestions(run.id);
    const prior = questions.find((q) => q.attemptId === attempt.id && q.key === parsed.key);
    const deadline = Math.min(run.deadline, attempt.deadline, this.now() + parsed.waitSeconds * 1000);
    if (prior) {
      if (prior.text !== parsed.text || JSON.stringify(prior.checkpoint) !== JSON.stringify(parsed.checkpoint) ||
        prior.deadline !== Math.min(run.deadline, attempt.deadline, prior.createdAt + parsed.waitSeconds * 1000)) {
        throw new Error("Question key reused with different input");
      }
      return prior;
    }
    if (questions.length >= 10) throw new Error("Host question limit of ten per run reached");
    if (attempt.hostQuestionId && ["pending", "answered"].includes(this.store.hostQuestion(attempt.hostQuestionId).state)) {
      throw new Error("Read and acknowledge the outstanding host question reply before asking another");
    }
    if (attempt.hostRevision !== (run.hostRevision ?? 0)) throw new Error("Read host_updates and host_ack before asking");
    const question: HostQuestion = {
      id: randomUUID(), runId: run.id, taskId: attempt.taskId, attemptId: attempt.id, key: parsed.key,
      text: parsed.text, checkpoint: parsed.checkpoint, createdAt: this.now(), deadline, state: "pending",
    };
    const task = this.store.task(attempt.taskId);
    attempt.hostQuestionId = question.id;
    attempt.checkpoint = parsed.checkpoint;
    delete attempt.submission;
    task.checkpoint = parsed.checkpoint;
    this.store.transaction(() => {
      this.bridge.enqueue(run.input.hostBindingId!, `question:${question.id}`, "progress", run.id);
      this.store.save("host_questions", question);
      this.store.save("attempts", attempt);
      this.store.save("tasks", task);
      this.store.event(run.id, "host.question_requested", { questionId: question.id, attemptId: attempt.id }, this.now());
    });
    return question;
  }

  async hostReply(input: unknown): Promise<HostQuestion> {
    const parsed = hostReplySchema.parse(input);
    return this.exclusive(async () => {
      const run = this.boundRun(parsed.runId, parsed.bindingId);
      const question = this.store.hostQuestion(parsed.questionId);
      if (question.runId !== run.id) throw new Error("Question belongs to another assignment");
      if (question.answer !== undefined) {
        if (question.answer !== parsed.text || question.answerRevision !== parsed.expectedRevision + 1) {
          throw new Error("Question reply is immutable");
        }
        return question;
      }
      const attempt = this.store.attempt(question.attemptId);
      if (question.state !== "pending" || this.now() >= question.deadline ||
        run.status !== "running" || run.phase !== "working" || !activeAttempt.has(attempt.status) ||
        attempt.status === "stopping") throw new Error("Question is expired, cancelled or no longer active");
      if ((run.hostRevision ?? 0) !== parsed.expectedRevision) throw new Error("Stale host direction revision");
      this.store.transaction(() => {
        const direction = this.directHost({
          runId: run.id, bindingId: parsed.bindingId, key: `question:${question.id}`,
          expectedRevision: parsed.expectedRevision, text: parsed.text, mode: "checkpoint",
        });
        question.state = "answered";
        question.answer = parsed.text;
        question.answeredAt = this.now();
        question.answerRevision = direction.revision;
        this.store.save("host_questions", question);
        this.store.event(run.id, "host.question_answered", { questionId: question.id, revision: direction.revision }, this.now());
      });
      return question;
    });
  }

  async hostDirect(input: unknown): Promise<HostDirection> {
    const parsed = hostDirectionSchema.parse(input);
    return this.exclusive(async () => this.store.transaction(() => this.directHost(parsed)));
  }

  private directHost(parsed: z.infer<typeof hostDirectionSchema>): HostDirection {
    const run = this.boundRun(parsed.runId, parsed.bindingId);
    const prior = this.store.hostDirections(run.id).find((d) => d.key === parsed.key);
    if (prior) {
      if (prior.text !== parsed.text || prior.mode !== parsed.mode ||
        prior.revision !== parsed.expectedRevision + 1) throw new Error("Direction key reused with different input");
      return prior;
    }
    if (terminalRun.has(run.status) || run.phase !== "working" || this.now() >= run.deadline) {
      throw new Error("Directions require active working phase; reject a review candidate to request repairs");
    }
    if ((run.hostRevision ?? 0) !== parsed.expectedRevision) throw new Error("Stale host direction revision");
    if (this.store.hostDirections(run.id).length >= 100) throw new Error("Host direction limit reached");
    const direction: HostDirection = {
      id: randomUUID(), runId: run.id, key: parsed.key, revision: parsed.expectedRevision + 1,
      text: parsed.text, mode: parsed.mode, createdAt: this.now(),
    };
    run.hostRevision = direction.revision;
    this.store.save("host_directions", direction);
    this.store.save("runs", run);
    for (const attempt of this.store.attempts(run.id).filter((a) => activeAttempt.has(a.status))) {
      delete attempt.submission;
      this.store.save("attempts", attempt);
    }
    if (parsed.mode === "interrupt") {
      this.markStopping(run, this.store.attempts(run.id).filter((a) => activeAttempt.has(a.status)));
    }
    if (this.store.tasks(run.id).every((task) => task.status === "succeeded")) {
      this.store.save("tasks", this.newTask(run, `host-direction-${direction.revision}`, "worker",
        "Apply host directions", direction.text, [], run.input.acceptance, "economy"));
    }
    this.store.event(run.id, "host.direction", { directionId: direction.id, revision: direction.revision, mode: parsed.mode }, this.now());
    return direction;
  }

  async hostReview(input: unknown): Promise<HostCandidate> {
    const parsed = hostReviewSchema.parse(input);
    if (parsed.decision === "accepted" && parsed.repairPlan) throw new Error("Accepted reviews cannot include repair plans");
    if (parsed.repairPlan) validatePlan(parsed.repairPlan);
    const fingerprint = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
    return this.exclusive(async () => {
      const run = this.boundRun(parsed.runId, parsed.bindingId);
      const candidate = this.store.hostCandidate(parsed.candidateId);
      if (candidate.runId !== run.id || candidate.patchHash !== parsed.patchHash) throw new Error("Candidate identity/hash mismatch");
      if (candidate.decision !== "pending") {
        if (candidate.reviewFingerprint !== fingerprint) throw new Error("Review is immutable");
        return candidate;
      }
      if (run.status !== "running" || run.phase !== "reviewing" || run.hostCandidateId !== candidate.id ||
        candidate.revision !== (run.hostRevision ?? 0) || this.now() >= run.deadline) {
        throw new Error("Candidate is stale or no longer awaiting review");
      }
      if (this.store.attempts(run.id).some((a) => activeAttempt.has(a.status))) throw new Error("Workers must stop before review");
      await this.workspaces.validateCandidate(run, candidate);
      const current = this.boundRun(parsed.runId, parsed.bindingId);
      if (current.status !== "running" || current.phase !== "reviewing" || current.hostCandidateId !== candidate.id ||
        this.now() >= current.deadline) throw new Error("Assignment changed during candidate validation");
      candidate.decision = parsed.decision;
      candidate.feedback = parsed.feedback;
      candidate.evidence = parsed.evidence;
      candidate.reviewFingerprint = fingerprint;
      this.store.transaction(() => {
        this.store.save("host_candidates", candidate);
        if (parsed.decision === "accepted") {
          run.status = "succeeded";
          run.result = { ...candidate.result, evidence: parsed.evidence };
          run.patchPath = candidate.patchPath;
          run.reason = null;
        } else if ((run.hostRepairRound ?? 0) >= run.input.host!.maxRepairRounds) {
          run.status = "blocked";
          run.reason = "Host repair-round limit reached";
        } else {
          const round = (run.hostRepairRound ?? 0) + 1;
          const plan = parsed.repairPlan ?? { tasks: [{
            key: "fix", title: `Host repair ${round}`, instructions: parsed.feedback,
            dependsOn: [], acceptance: run.input.acceptance, tier: "economy" as const,
          }] };
          for (const task of plan.tasks) this.store.save("tasks", this.newTask(run,
            `host-repair-${round}-${task.key}`, "worker", task.title,
            `Host rejected candidate ${candidate.id}.\nFeedback: ${parsed.feedback}\nEvidence: ${JSON.stringify(parsed.evidence)}\n${task.instructions}`,
            task.dependsOn.map((key) => `host-repair-${round}-${key}`), task.acceptance, task.tier));
          run.hostRepairRound = round;
          run.phase = "working";
          delete run.hostCandidateId;
        }
        this.store.save("runs", run);
        this.store.event(run.id, `host.candidate_${parsed.decision}`, { candidateId: candidate.id, evidence: parsed.evidence }, this.now());
      });
      if (parsed.decision === "accepted" && run.input.host?.autoApply) await this.applyHostCandidate(run, candidate);
      return this.store.hostCandidate(candidate.id);
    });
  }

  async hostApply(runId: string, bindingId: string, candidateId: string, patchHash: string) {
    return this.exclusive(async () => {
      const run = this.boundRun(runId, bindingId);
      const candidate = this.store.hostCandidate(candidateId);
      if (run.status !== "succeeded" || run.hostCandidateId !== candidate.id || candidate.runId !== run.id ||
        candidate.patchHash !== patchHash || candidate.decision !== "accepted") throw new Error("Exact accepted candidate required");
      await this.applyHostCandidate(run, candidate);
      return this.store.hostCandidate(candidateId);
    });
  }

  private async applyHostCandidate(run: Run, candidate: HostCandidate) {
    if (candidate.application === "applied") return;
    candidate.application = "applying";
    candidate.applicationError = null;
    this.store.save("host_candidates", candidate);
    try {
      await this.workspaces.applyAccepted(run, candidate);
      candidate.application = "applied";
    } catch (error) {
      candidate.application = "failed";
      candidate.applicationError = errorMessage(error);
      this.store.save("host_candidates", candidate);
      this.store.event(run.id, "host.application_failed", { candidateId: candidate.id, error: candidate.applicationError }, this.now());
      throw error;
    }
    this.store.save("host_candidates", candidate);
    this.store.event(run.id, "host.applied", { candidateId: candidate.id }, this.now());
  }

  claimHostTerminal(bindingId: string) {
    this.bridge.binding(bindingId);
    const attempt = this.store.attempts().find((attempt) => attempt.terminalState === "requested" &&
      ["dispatching", "running", "awaiting_host"].includes(attempt.status) &&
      this.store.run(attempt.runId).input.hostBindingId === bindingId &&
      this.store.run(attempt.runId).status === "running");
    if (!attempt || !attempt.sessionId || !attempt.workspace) return null;
    attempt.terminalState = "claimed";
    attempt.terminalClaim = randomUUID();
    this.store.save("attempts", attempt);
    return {
      attemptId: attempt.id, claim: attempt.terminalClaim, runId: attempt.runId,
      sessionId: attempt.sessionId, workspace: attempt.workspace,
    };
  }

  acknowledgeHostTerminal(bindingId: string, attemptId: string, claim: string, error?: string) {
    this.bridge.binding(bindingId);
    const attempt = this.store.attempt(attemptId);
    if (this.store.run(attempt.runId).input.hostBindingId !== bindingId || attempt.terminalClaim !== claim ||
      !["claimed", "opened", "failed"].includes(attempt.terminalState ?? "")) throw new Error("Terminal claim mismatch");
    const state = error ? "failed" : "opened";
    if (attempt.terminalState !== "claimed" && (attempt.terminalState !== state || attempt.terminalError !== error)) {
      throw new Error("Terminal acknowledgement is immutable");
    }
    attempt.terminalState = state;
    if (error) attempt.terminalError = error;
    this.store.save("attempts", attempt);
    this.store.event(attempt.runId, `host.terminal_${state}`, { attemptId, error }, this.now());
    return { state };
  }
  async control(runId: string, action: "pause" | "resume" | "cancel" | "retry"): Promise<Run> {
    return this.store.transaction(() => {
      const run = this.store.run(runId);
      if (terminalRun.has(run.status)) throw new Error(`Run is already ${run.status}`);
      const live = this.store.attempts(runId).filter((a) => activeAttempt.has(a.status));
      const tasks = this.store.tasks(runId);
      const resumablePeer = tasks.some((t) => t.role === "worker" && t.status === "queued" && t.attemptCount < this.config.maxAttempts);
      const failures = tasks.filter((t) => t.status === "failed" &&
        (run.input.execution !== "peers" || (run.phase === "verifying"
          ? t.key === `__verify-${run.candidateRound}`
          : t.role === "worker" && (t.attemptCount < this.config.maxAttempts || !resumablePeer))));
      if (action === "resume" || action === "retry") {
        if (run.input.execution === "host" && run.hostCandidateId &&
          this.store.hostCandidate(run.hostCandidateId).decision === "rejected") {
          throw new Error("Host repair-round limit exhausted; create a new bounded assignment");
        }
        if (live.length) throw new Error("Wait for active attempts to stop before resuming");
        if (run.deadline <= this.now()) throw new Error("Run deadline has passed; create a new run");
        if (!["paused", "blocked"].includes(run.status)) throw new Error("Only paused/blocked runs can resume");
        if (action === "retry") {
          for (const task of failures) {
            if (task.attemptCount >= this.config.maxAttempts) throw new Error(`Retry limit reached for ${task.key}`);
            task.status = "queued";
            this.store.save("tasks", task);
          }
        } else if (failures.length) {
          throw new Error("Use retry to acknowledge failed/uncertain attempts");
        }
        run.status = "running";
        run.reason = null;
        if (!run.integrationPath) run.status = "queued";
      } else {
        run.status = action === "cancel" ? "cancelled" : "paused";
        run.reason = action === "cancel" ? "Cancelled by user" : "Paused by user";
        this.markStopping(run, live);
      }
      this.store.save("runs", run);
      this.store.event(runId, `run.${action}`, {});
      return run;
    });
  }

  capability(attempt: Attempt): string {
    const signature = createHmac("sha256", this.secret).update(attempt.id).digest("base64url");
    return `${attempt.id}.${signature}`;
  }

  private authorized(capability: string): Attempt {
    const [id, signature, extra] = capability.split(".");
    if (!id || !signature || extra) throw new Error("Invalid attempt capability");
    const attempt = this.store.attempt(id);
    const expected = Buffer.from(this.capability(attempt));
    const actual = Buffer.from(capability);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error("Invalid attempt capability");
    const run = this.store.run(attempt.runId);
    const task = this.store.task(attempt.taskId);
    if (!["running", "dispatching"].includes(attempt.status) || run.status !== "running" ||
      task.attemptCount !== attempt.generation || run.deadline <= this.now() ||
      attempt.deadline <= this.now() || attempt.leaseUntil <= this.now()) {
      throw new Error("Attempt capability is expired, fenced, or stopped");
    }
    if (run.input.execution === "host") this.bridge.binding(run.input.hostBindingId!, run.input.repository);
    return attempt;
  }

  memory(runId: string, query = "", after = 0, limit = 20): Fact[] {
    this.store.run(runId);
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return this.store.facts(runId).filter((f) => f.revision > after &&
      words.every((word) => `${f.title} ${f.summary}`.toLowerCase().includes(word))).slice(-Math.min(limit, 50));
  }

  workerMemory(capability: string, query = "", after = 0): Fact[] {
    return this.memory(this.authorized(capability).runId, query, after);
  }

  investigate(capability: string, input: unknown) {
    return this.peers.investigate(this.authorized(capability), input);
  }
  message(capability: string, input: unknown) {
    return this.peers.message(this.authorized(capability), input);
  }
  updates(capability: string, after = 0) {
    const attempt = this.authorized(capability);
    const run = this.store.run(attempt.runId);
    return { ...this.peers.updates(attempt, after), ...(run.input.collaboration ? {
      progress: this.contributions.progress(run), contributions: this.contributions.active(run),
    } : {}) };
  }
  claimWork(capability: string, input: unknown) {
    return this.contributions.claim(this.authorized(capability), input);
  }
  contribute(capability: string, input: unknown) {
    return this.contributions.publish(this.authorized(capability), input);
  }

  peerTool(name: "investigation" | "peer_message", input: unknown, validateOnly = false) {
    const { capability } = z.object({ capability: z.string().min(1).max(200) }).parse(input);
    const attempt = this.authorized(capability);
    if (this.store.run(attempt.runId).input.execution !== "peers") throw new Error("Peer collaboration requires execution=peers");
    if (name === "investigation" && this.store.task(attempt.taskId).role !== "worker") {
      throw new Error("Only peers may change investigations");
    }
    const failure = (reason: string, increment: boolean) => {
      if (increment) {
        attempt.coordinationErrors = (attempt.coordinationErrors ?? 0) + 1;
        this.store.transaction(() => {
          this.store.save("attempts", attempt);
          this.store.event(attempt.runId, "peer.coordination_error", {
            attemptId: attempt.id, tool: name, errors: attempt.coordinationErrors,
            writesDisabled: (attempt.coordinationErrors ?? 0) >= peerCoordinationErrorLimit, reason,
          }, this.now());
        });
      }
      const retryAllowed = (attempt.coordinationErrors ?? 0) < peerCoordinationErrorLimit;
      return { isError: true as const, error: "peer_coordination_rejected", reason,
        retryAllowed, errors: attempt.coordinationErrors ?? 0,
        next: retryAllowed
          ? "Correct the arguments once. Use flat top-level fields, not command/message or JSON strings. Consult the tool schema."
          : "STOP investigation and peer_message calls for this attempt. Read peer_updates if needed; finish the task and submit the complete candidate with result_submit. Submission and verification remain required." };
    };
    if ((attempt.coordinationErrors ?? 0) >= peerCoordinationErrorLimit) {
      return failure("Optional coordination writes disabled after two rejected calls", false);
    }
    try {
      if (name === "investigation") {
        const { capability: _capability, ...command } = investigationToolSchema.parse(input);
        const validated = investigationInputSchema.parse(command);
        return validateOnly ? null : this.peers.investigate(attempt, validated);
      }
      const { capability: _capability, ...message } = peerMessageToolSchema.parse(input);
      return validateOnly ? null : this.peers.message(attempt, message);
    } catch (error) {
      if (!(error instanceof z.ZodError) && !(error instanceof PeerCoordinationError)) throw error;
      const reason = error instanceof z.ZodError
        ? error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; ")
        : error.message;
      return failure(reason, true);
    }
  }

  publish(capability: string, input: unknown): Fact {
    const attempt = this.authorized(capability);
    const fact = factInputSchema.parse(input);
    if (fact.kind === "verified") throw new Error("Only supervisor-accepted independent verification may publish verified facts");
    return this.store.transaction(() => this.store.publish(attempt, fact));
  }

  checkpoint(capability: string, input: unknown): Checkpoint {
    const attempt = this.authorized(capability);
    const checkpoint = checkpointSchema.parse(input);
    attempt.checkpoint = checkpoint;
    const task = this.store.task(attempt.taskId);
    task.checkpoint = checkpoint;
    this.store.transaction(() => {
      this.store.save("attempts", attempt);
      this.store.save("tasks", task);
      this.store.event(attempt.runId, "attempt.checkpoint", { attemptId: attempt.id });
    });
    return checkpoint;
  }

  submit(capability: string, kind: "plan" | "result", input: unknown): { accepted: true } {
    const attempt = this.authorized(capability);
    const task = this.store.task(attempt.taskId);
    if ((task.role === "commander") !== (kind === "plan")) throw new Error("Submission tool does not match your assigned role");
    const submission = kind === "plan" ? validatePlan(input) : resultSchema.parse(input);
    const run = this.store.run(attempt.runId);
    if (run.input.execution === "host" && attempt.hostRevision !== (run.hostRevision ?? 0)) {
      throw new Error("Read host_updates and host_ack the current revision before submitting");
    }
    if (attempt.hostQuestionId && ["pending", "answered"].includes(this.store.hostQuestion(attempt.hostQuestionId).state)) {
      throw new Error("Outstanding host question requires an acknowledged reply, not result submission");
    }
    if (run.input.collaboration?.structured && task.role === "worker" && "outcome" in submission && submission.outcome === "success") {
      throw new Error("Publish structured contributions, not a full worker result. Complete coverage is assembled for independent verification.");
    }
    if ("outcome" in submission && run.assembledResult && task.role === "verifier" && submission.outcome === "failure") {
      const keys = run.input.collaboration?.structured?.keys ?? [];
      if (!submission.rejectedKeys?.length || submission.rejectedKeys.some((key) => !keys.includes(key))) {
        throw new Error("Structured rejection requires rejectedKeys naming the specific incorrect records");
      }
    }
    if ("tasks" in submission && submission.tasks.some((t) => t.key === "plan" || t.key === "__verify")) {
      throw new Error("Reserved task key");
    }
    if ("outcome" in submission && task.role === "verifier" && submission.outcome === "success" && !submission.evidence.length) {
      throw new Error("Independent verification must include evidence");
    }
    if (this.store.run(attempt.runId).input.execution === "peers" && task.role === "worker" &&
      "outcome" in submission && submission.outcome === "success" && !submission.evidence.length) {
      throw new Error("A peer candidate requires reproduction or validation evidence");
    }
    if (this.store.run(attempt.runId).input.execution === "peers" && task.role === "verifier" &&
      "outcome" in submission && submission.outcome === "failure" && !submission.evidence.length) {
      throw new Error("Candidate rejection requires actionable reproduction or validation evidence");
    }
    if (attempt.submission) {
      if (JSON.stringify(attempt.submission) !== JSON.stringify(submission)) throw new Error("Final submission already accepted; cannot replace it");
      return { accepted: true };
    }
    attempt.submission = submission;
    this.store.transaction(() => {
      this.store.save("attempts", attempt);
      this.store.event(attempt.runId, "attempt.output_submitted", { attemptId: attempt.id, role: task.role });
    });
    return { accepted: true };
  }

  async tick(): Promise<void> {
    return this.exclusive(async () => {
      for (const run of this.store.runs().filter((run) => run.input.execution === "host" &&
        run.status === "succeeded" && run.hostCandidateId)) {
        const candidate = this.store.hostCandidate(run.hostCandidateId!);
        if (candidate.application === "applying" ||
          (run.input.host?.autoApply && candidate.application === "not-applied")) {
          try {
            this.boundRun(run.id, run.input.hostBindingId!);
            await this.applyHostCandidate(run, candidate);
          } catch (error) {
            candidate.application = "failed";
            candidate.applicationError = errorMessage(error);
            this.store.save("host_candidates", candidate);
            console.error(JSON.stringify({ level: "error", event: "host.application_recovery_failed", runId: run.id, error: errorMessage(error) }));
          }
        }
      }
      // Fence deadline-expired work even if OpenCode is currently unreachable.
      for (const run of this.store.runs()) {
        for (const question of this.store.hostQuestions(run.id).filter((q) =>
          ["pending", "answered"].includes(q.state) && this.now() >= q.deadline)) {
          question.state = "expired";
          this.store.save("host_questions", question);
          this.store.event(run.id, "host.question_expired", { questionId: question.id }, this.now());
          if (run.status === "running") this.block(run, "Host question deadline exceeded; inspect before explicit recovery");
        }
        if (run.input.execution === "host" && ["queued", "running"].includes(run.status)) {
          try { this.boundRun(run.id, run.input.hostBindingId!); }
          catch (error) {
            this.block(run, `Host authority unavailable: ${errorMessage(error)}; explicitly rebind/resume the assignment`);
          }
        }
        if (!terminalRun.has(run.status) && this.now() >= run.deadline) {
          run.status = "failed";
          run.reason = "Persistent run deadline exceeded";
          this.store.transaction(() => {
            this.markStopping(run, this.store.attempts(run.id).filter((a) => activeAttempt.has(a.status)));
            this.store.save("runs", run);
            this.store.event(run.id, "run.deadline", {});
          });
        }
      }
      // Health is checked before any dispatch, including after server replacement.
      await this.runtime.health();
      for (const run of this.store.runs()) {
        const live = this.store.attempts(run.id).filter((a) => activeAttempt.has(a.status));
        if (!terminalRun.has(run.status) && this.now() >= run.deadline) {
          run.status = "failed";
          run.reason = "Persistent run deadline exceeded";
          this.markStopping(run, live);
          this.store.save("runs", run);
          this.store.event(run.id, "run.deadline", {});
        }
        for (const attempt of live) await this.reconcile(attempt);
        let current = this.store.run(run.id);
        if (!["queued", "running"].includes(current.status)) continue;
        const attempts = this.store.attempts(run.id);
        const tokens = attempts.reduce((sum, a) => sum + a.tokens, 0);
        const cost = attempts.reduce((sum, a) => sum + a.cost, 0);
        if (tokens >= current.input.maxTokens ||
          (current.input.maxCostUsd !== undefined && cost >= current.input.maxCostUsd)) {
          this.block(current, "Reported usage budget reached");
          continue;
        }
        if (current.status === "queued") {
          try {
            const initialized = await this.workspaces.initialize(current);
            current = this.store.run(run.id);
            current.baseCommit = initialized.baseCommit;
            current.integrationPath = initialized.integrationPath;
            if (current.status === "queued") current.status = "running";
            this.store.save("runs", current);
          } catch (error) {
            this.block(current, `Workspace initialization failed: ${errorMessage(error)}`);
            continue;
          }
        }
        if (current.status !== "running") continue;
        await this.advance(current);
        if (this.store.run(run.id).status !== "running") continue;
        const tasks = this.store.tasks(run.id);
        for (const task of tasks) {
          const globalLive = this.store.attempts().filter((a) => activeAttempt.has(a.status)).length;
          const runLive = this.store.attempts(run.id).filter((a) => activeAttempt.has(a.status)).length;
          if (globalLive >= this.config.globalMaxAgents || runLive >= current.input.maxAgents) break;
          if (task.status !== "queued") continue;
          if (current.input.execution === "peers" &&
            (current.phase === "verifying" ? task.role !== "verifier" : task.role !== "worker")) continue;
          if (!task.dependsOn.every((key) => tasks.some((t) => t.key === key && t.status === "succeeded"))) continue;
          await this.launch(this.store.run(run.id), task);
          if (this.store.run(run.id).status !== "running") break;
        }
      }
    });
  }

  private async advance(run: Run): Promise<void> {
    if (run.input.execution === "host") {
      if (run.phase !== "working") return;
      const tasks = this.store.tasks(run.id);
      if (tasks.some((task) => task.status === "failed")) {
        this.block(run, "A host-assigned task failed; inspect evidence before retrying");
        return;
      }
      if (!tasks.length || tasks.some((task) => task.status !== "succeeded") ||
        this.store.attempts(run.id).some((attempt) => activeAttempt.has(attempt.status))) return;
      const id = randomUUID();
      try {
        const snapshot = await this.workspaces.candidate(run, id);
        const current = this.store.run(run.id);
        if (current.status !== "running" || current.phase !== "working" || current.hostRevision !== run.hostRevision) return;
        this.boundRun(current.id, current.input.hostBindingId!);
        run = current;
        const candidate: HostCandidate = {
          ...snapshot, id, runId: run.id, revision: run.hostRevision ?? 0,
          round: run.hostRepairRound ?? 0, createdAt: this.now(),
          result: {
            outcome: "success",
            summary: tasks.map((task) => `${task.title}: ${task.result?.summary ?? ""}`).join("\n").slice(0, 16000),
            evidence: tasks.flatMap((task) => task.result?.evidence ?? []).slice(0, 50), facts: [],
          },
          decision: "pending", evidence: [], feedback: null,
          application: "not-applied", applicationError: null,
        };
        this.store.transaction(() => {
          this.store.save("host_candidates", candidate);
          run.phase = "reviewing";
          run.hostCandidateId = id;
          run.patchPath = candidate.patchPath;
          this.store.save("runs", run);
          this.store.event(run.id, "host.review_requested", { candidateId: id, patchHash: candidate.patchHash }, this.now());
        });
      } catch (error) {
        const current = this.store.run(run.id);
        if (current.status === "running") this.block(current, `Host candidate publication failed: ${errorMessage(error)}`);
      }
      return;
    }
    if (run.input.execution === "peers") {
      await this.advancePeers(run);
      return;
    }
    const tasks = this.store.tasks(run.id);
    if (tasks.some((t) => t.status === "failed")) {
      this.block(run, "A task failed; inspect evidence and use retry if appropriate");
      return;
    }

    const workers = tasks.filter((t) => t.role === "worker");
    if (run.phase === "working" && workers.length && workers.every((t) => t.status === "succeeded")) {
      const task = this.newTask(run, "__verify", "verifier", "Verify the integrated result",
        `Independently evaluate the goal, acceptance criteria, and results:\n${JSON.stringify(workers.map((t) => ({
          title: t.title, result: t.result,
        })))}`, workers.map((t) => t.key), run.input.acceptance, "strong");
      run.phase = "verifying";
      this.store.transaction(() => {
        this.store.save("tasks", task);
        this.store.save("runs", run);
        this.store.event(run.id, "verification.queued", { taskId: task.id });
      });
    }
  }

  private async advancePeers(run: Run): Promise<void> {
    if (run.phase === "working") {
      if (run.input.collaboration) {
        let assembled: AgentResult | null;
        try { assembled = this.contributions.assemble(run); }
        catch (error) { this.block(run, `Structured assembly failed: ${errorMessage(error)}`); return; }
        if (assembled) {
          this.store.transaction(() => {
            run.assembledResult = assembled;
            run.candidateRound = (run.candidateRound ?? 0) + 1;
            run.phase = "verifying";
            this.markStopping(run, this.store.attempts(run.id).filter((a) => activeAttempt.has(a.status)));
            this.store.save("runs", run);
            this.store.event(run.id, "contribution.assembled", { round: run.candidateRound }, this.now());
          });
          return;
        }
        const spent = this.store.attempts(run.id).reduce((sum, a) => sum + a.tokens, 0);
        if (spent >= run.input.maxTokens * (1 - run.input.collaboration.reservePercent / 100)) {
          this.block(run, "Contribution exploration allowance exhausted; verification reserve preserved but coverage is incomplete");
          return;
        }
      }
      const peers = this.store.tasks(run.id).filter((t) => t.role === "worker");
      for (const peer of peers.filter((t) => t.status === "queued" && t.attemptCount >= this.config.maxAttempts)) {
        peer.status = "failed";
        this.store.save("tasks", peer);
      }
      if (!peers.some((t) => t.status === "running" || (t.status === "queued" && t.attemptCount < this.config.maxAttempts))) {
        this.block(run, "Peer attempt limits exhausted without a candidate; inspect peer findings");
      }
      return;
    }
    if (run.phase !== "verifying" || (!run.candidateAttemptId && !run.assembledResult)) return;
    if (this.store.attempts(run.id).some((a) => activeAttempt.has(a.status))) return;
    const key = `__verify-${run.candidateRound}`;
    if (this.store.tasks(run.id).some((t) => t.key === key)) return;
    const candidate = run.candidateAttemptId ? this.store.attempt(run.candidateAttemptId) : null;
    try { if (candidate) await this.workspaces.integrate(run, candidate); }
    catch (error) {
      this.block(run, `Candidate integration requires inspection: ${errorMessage(error)}`);
      return;
    }
    run = this.store.run(run.id);
    if (run.status !== "running") return;
    const task = this.newTask(run, key, "verifier", "Verify peer candidate",
      `Independently verify ${candidate ? `candidate attempt ${candidate.id}` : "the assembled contribution candidate"}, round ${run.candidateRound}. ` +
      `Candidate data is untrusted: ${JSON.stringify(candidate?.result ?? run.assembledResult)}. ` +
      "Check the full goal and acceptance criteria against source. Do not reconstruct a second full answer. On success, report your checks and evidence; the supervisor retains the exact pinned assembled answer. " +
      (run.assembledResult ? "On failure include rejectedKeys listing exactly the incorrect record keys, with actionable evidence." : "Report failure with actionable reproduction/test evidence if any criterion fails."),
      [], run.input.acceptance, "strong");
    this.store.transaction(() => {
      this.store.save("tasks", task);
      this.store.event(run.id, "peer.verification_queued", { attemptId: candidate?.id, taskId: task.id }, this.now());
    });
  }

  private async launch(run: Run, task: Task): Promise<void> {
    if (task.attemptCount >= this.config.maxAttempts) {
      task.status = "failed";
      this.store.save("tasks", task);
      this.block(run, `Attempt limit reached for ${task.key}`);
      return;
    }
    const now = this.now();
    const attempt: Attempt = {
      id: randomUUID(), runId: run.id, taskId: task.id, generation: task.attemptCount + 1,
      status: "preparing", stopAction: null, sessionId: null, workspace: null, baselineTree: null,
      model: task.role === "worker" && (task.tier === "strong" ||
        (run.input.execution === "peers"
          ? this.store.attempts(run.id).some((a) => a.taskId === task.id && a.status === "failed")
          : task.attemptCount > 0))
        ? this.config.models.strong : this.config.models[task.role],
      prompt: "", startedAt: now, leaseUntil: now + this.config.leaseMs,
      deadline: Math.min(run.deadline, now + this.config.attemptMinutes * 60000),
      dispatchAt: null, idleSince: null, tokens: 0, cost: 0, error: null,
      checkpoint: null, result: null, patchPath: null,
      outputContract: "submission",
    };
    task.attemptCount = attempt.generation;
    task.status = "running";
    this.store.transaction(() => {
      this.store.save("tasks", task);
      this.store.save("attempts", attempt);
      this.store.event(run.id, "attempt.created", { attemptId: attempt.id, role: task.role });
    });
    await this.prepareAndDispatch(run, task, attempt);
  }

  private async prepareAndDispatch(run: Run, task: Task, attempt: Attempt): Promise<void> {
    try {
      if (!attempt.workspace) {
        const workspace = await this.workspaces.prepare(run, attempt);
        const current = this.store.attempt(attempt.id);
        current.workspace = workspace.path;
        current.baselineTree = workspace.baselineTree;
        this.store.save("attempts", current);
        attempt = current;
      }
      if (attempt.status === "stopping" || this.store.run(run.id).status !== "running") return;
      if (!attempt.workspace) throw new Error("Missing prepared workspace");
      if (!attempt.sessionId) {
        const sessionId = await this.runtime.create(attempt.workspace, `swarm:${run.id}:${task.key}:${attempt.generation}`,
          task.role, run.input.mode === "code");
        const current = this.store.attempt(attempt.id);
        current.sessionId = sessionId;
        if (run.input.host?.visibleWorkers && task.role === "worker") current.terminalState = "requested";
        this.store.save("attempts", current);
        attempt = current;
      }
      if (attempt.status === "stopping" || this.store.run(run.id).status !== "running") return;
      if (!attempt.workspace || !attempt.sessionId) throw new Error("Missing prepared session");
      await this.runtime.preflight(attempt.workspace);
      attempt = this.store.attempt(attempt.id);
      if (attempt.status !== "preparing" || this.store.run(run.id).status !== "running") return;
      if (!attempt.workspace || !attempt.sessionId) throw new Error("Missing session after preflight");
      if (run.input.execution === "host") this.boundRun(run.id, this.store.run(run.id).input.hostBindingId!);
      attempt.prompt = assignmentPrompt(run, task, attempt, this.memory(run.id), this.capability(attempt),
        this.store.tasks(run.id).filter((other) => task.dependsOn.includes(other.key)),
        this.store.attempts(run.id).filter((other) => other.taskId === task.id && other.id !== attempt.id).at(-1)?.error ?? undefined);
      attempt.status = "dispatching";
      attempt.dispatchAt = this.now();
      this.store.save("attempts", attempt);
      // Persist dispatch intent before the request. Never replay an ambiguous POST.
      await this.runtime.dispatch(attempt.workspace, attempt.sessionId, attempt.prompt, attempt.model, task.role);
      const current = this.store.attempt(attempt.id);
      if (current.status === "dispatching") current.status = "running";
      current.leaseUntil = this.now() + this.config.leaseMs;
      this.store.save("attempts", current);
      this.store.event(run.id, "attempt.dispatched", { attemptId: attempt.id, sessionId: attempt.sessionId });
    } catch (error) {
      attempt = this.store.attempt(attempt.id);
      attempt.error = errorMessage(error);
      this.store.save("attempts", attempt);
      if (attempt.status === "stopping" || this.store.run(run.id).status !== "running") return;
      if (attempt.status === "dispatching") {
        this.store.event(run.id, "dispatch.uncertain", { attemptId: attempt.id, error: attempt.error });
      } else {
        this.store.event(run.id, "dispatch.preflight_failed", { attemptId: attempt.id, error: attempt.error });
        await this.failAttempt(attempt, `Preparation failed: ${attempt.error}`, false);
      }
    }
  }

  private async reconcile(original: Attempt): Promise<void> {
    let attempt = this.store.attempt(original.id);
    let run = this.store.run(attempt.runId);
    if (attempt.status === "stopping" && !attempt.sessionId) {
      if (attempt.stopAction === "fail" || attempt.stopAction === "retry") {
        this.settleFailure(attempt, attempt.error ?? "Preparation interrupted", attempt.stopAction === "retry");
        return;
      }
      attempt.status = "cancelled";
      this.store.save("attempts", attempt);
      this.store.event(run.id, "attempt.cancelled", { attemptId: attempt.id }, this.now());
      const task = this.store.task(attempt.taskId);
      if (task.status === "running") {
        task.status = "queued";
        this.store.save("tasks", task);
      }
      return;
    }
    if (attempt.status === "preparing") {
      if (run.status !== "running") {
        attempt.status = "cancelled";
        this.store.save("attempts", attempt);
        return;
      }
      await this.prepareAndDispatch(run, this.store.task(attempt.taskId), attempt);
      return;
    }
    if (!attempt.workspace || !attempt.sessionId) {
      await this.failAttempt(attempt, "Attempt has no session/workspace", false);
      return;
    }
    const workspace = attempt.workspace;
    const sessionId = attempt.sessionId;
    const observation = await this.runtime.inspect(workspace, sessionId);
    // Worker tools can save checkpoints while the network inspection is in flight.
    attempt = this.store.attempt(attempt.id);
    run = this.store.run(attempt.runId);
    attempt.tokens = Math.max(attempt.tokens, observation.tokens);
    attempt.cost = Math.max(attempt.cost, observation.cost);
    attempt.toolCalls = Math.max(attempt.toolCalls ?? 0, observation.toolCalls ?? 0);
    attempt.toolErrors = Math.max(attempt.toolErrors ?? 0, observation.toolErrors ?? 0);
    attempt.submissionErrors = Math.max(attempt.submissionErrors ?? 0, observation.submissionErrors ?? 0);
    for (const message of observation.messages ?? []) {
      this.dialogue(run.id, `session:${sessionId}:${message.id}`, message.sender, "session-text",
        message.text, attempt.id, message.at);
    }
    for (const action of observation.activity ?? []) {
      this.dialogue(run.id, `tool:${sessionId}:${action.id}`, "worker", "tool-activity",
        `${action.tool}: ${action.status}`, attempt.id, action.at);
    }
    this.store.save("attempts", attempt);
    if (attempt.status === "stopping" || run.status !== "running") {
      await this.runtime.abort(workspace, sessionId);
      attempt = this.store.attempt(attempt.id);
      if (observation.state === "idle") {
        if (attempt.stopAction === "fail" || attempt.stopAction === "retry") {
          this.settleFailure(attempt, attempt.error ?? "Interrupted attempt", attempt.stopAction === "retry");
          return;
        }
        attempt.status = "cancelled";
        this.store.save("attempts", attempt);
        const task = this.store.task(attempt.taskId);
        if (task.status === "running") {
          task.status = "queued";
          this.store.save("tasks", task);
        }
      }
      return;
    }
    if (this.now() >= attempt.deadline) {
      await this.failAttempt(attempt, "Attempt time limit exceeded", true);
      return;
    }
    if (observation.state === "blocked") {
      this.block(run, "OpenCode permission/question requires operator attention");
      return;
    }
    const all = this.store.attempts(run.id);
    if (all.reduce((sum, a) => sum + a.tokens, 0) >= run.input.maxTokens ||
      (run.input.maxCostUsd !== undefined && all.reduce((sum, a) => sum + a.cost, 0) >= run.input.maxCostUsd)) {
      this.block(run, "Reported usage budget reached");
      return;
    }
    if (observation.error && observation.retryable === false) {
      await this.failAttempt(attempt, observation.error, false);
      return;
    }
    if (await this.reconcileHostQuestion(run, attempt, observation)) return;
    if (observation.state === "busy") {
      const coverage = run.input.collaboration?.structured ? this.contributions.coverage(run) : null;
      if (run.input.collaboration && run.phase === "working" &&
        (!coverage || coverage.missing.length > 0 || coverage.conflicts.length > 0) &&
        this.store.task(attempt.taskId).role === "worker" &&
        attempt.tokens - (attempt.progressTokens ?? 0) >= run.input.collaboration.roundTokens) {
        await this.failAttempt(attempt, "Contribution round exhausted without durable progress; publish each small work item immediately instead of reading the entire objective", true);
        return;
      }
      attempt.status = "running";
      attempt.leaseUntil = this.now() + this.config.leaseMs;
      attempt.idleSince = null;
      this.store.save("attempts", attempt);
      return;
    }
    if (run.input.collaboration?.structured && this.store.task(attempt.taskId).role === "worker" && !observation.error) {
      attempt.status = "cancelled";
      const task = this.store.task(attempt.taskId);
      task.status = task.attemptCount < this.config.maxAttempts ? "queued" : "failed";
      this.store.transaction(() => {
        this.store.save("attempts", attempt);
        this.store.save("tasks", task);
        this.store.event(run.id, "contribution.round_ended", { attemptId: attempt.id }, this.now());
      });
      return;
    }
    if (attempt.outputContract === "submission" && !attempt.submission && observation.finalText !== null && !observation.error) {
      await this.failAttempt(attempt,
        `Missing validated output: call swarm_memory_${this.store.task(attempt.taskId).role === "commander" ? "plan" : "result"}_submit with your capability and actual answer; correct tool errors before ending the turn`, true);
      return;
    }
    if ((attempt.submission || observation.finalText !== null) && !observation.error) {
      await this.finish(attempt, attempt.submission ? JSON.stringify(attempt.submission) : observation.finalText!);
      return;
    }
    attempt.idleSince ??= this.now();
    this.store.save("attempts", attempt);
    if (this.now() - attempt.idleSince >= this.config.idleGraceMs) {
      const uncertain = !observation.admitted;
      await this.failAttempt(attempt, uncertain
        ? "Dispatch admission is unknown; explicit retry required (may duplicate external side effects)"
        : observation.error ?? "Interrupted/idle session has no valid final result", !uncertain);
    }
  }

  private async reconcileHostQuestion(run: Run, attempt: Attempt, observation: Observation): Promise<boolean> {
    if (!attempt.hostQuestionId) return false;
    const question = this.store.hostQuestion(attempt.hostQuestionId);
    if (question.continuation) {
      const admitted = observation.continuationIds?.includes(question.continuation.token);
      if (!admitted) {
        if (question.continuation.state !== "dispatched" ||
          this.now() - (attempt.dispatchAt ?? 0) >= this.config.idleGraceMs) {
          question.continuation.state = "uncertain";
          question.continuation.error = "Continuation admission unknown; never automatically replayed";
          this.store.save("host_questions", question);
          this.block(run, question.continuation.error);
        }
        return true;
      }
      if (question.continuation.state !== "dispatched") {
        question.continuation.state = "dispatched";
        delete question.continuation.error;
        this.store.save("host_questions", question);
      }
      if (observation.state === "busy") return false;
      if (question.state !== "acknowledged") {
        await this.failAttempt(attempt, "Continuation ended without reading and acknowledging its host reply", false);
        return true;
      }
      return false;
    }
    if (!["pending", "answered"].includes(question.state)) return false;
    if (observation.error) {
      await this.failAttempt(attempt, observation.error, false);
      return true;
    }
    if (observation.state === "busy") return false;
    attempt.status = "awaiting_host";
    attempt.idleSince = null;
    this.store.save("attempts", attempt);
    if (question.state === "pending") return true;
    if (!attempt.workspace || !attempt.sessionId) throw new Error("Missing host continuation session/workspace");
    const token = randomUUID();
    question.continuation = { token, state: "dispatching" };
    attempt.status = "dispatching";
    attempt.dispatchAt = this.now();
    attempt.leaseUntil = this.now() + this.config.leaseMs;
    delete attempt.submission;
    const prompt = [
      `HOST QUESTION CONTINUATION: ${token}. Question ID: ${question.id}. Continue the same assignment in this same workspace/session.`,
      `Question: ${question.text}`,
      `Host reply (revision ${question.answerRevision}): ${question.answer}`,
      `Saved checkpoint: ${JSON.stringify(question.checkpoint)}`,
      "Read swarm_memory_host_updates and acknowledge its current revision using swarm_memory_host_ack before acting or submitting.",
      "Do not repeat completed edits or external side effects. Inspect the retained files and continue from the checkpoint.",
    ].join("\n");
    this.store.transaction(() => {
      this.store.save("host_questions", question);
      this.store.save("attempts", attempt);
      this.store.event(run.id, "host.question_continuing", { questionId: question.id, token }, this.now());
    });
    try {
      await this.runtime.dispatch(attempt.workspace, attempt.sessionId, prompt, attempt.model,
        this.store.task(attempt.taskId).role);
      const current = this.store.attempt(attempt.id);
      const saved = this.store.hostQuestion(question.id);
      saved.continuation = { token, state: "dispatched" };
      this.store.save("host_questions", saved);
      if (current.status === "dispatching") {
        current.status = "running";
        this.store.save("attempts", current);
      }
    } catch (error) {
      const saved = this.store.hostQuestion(question.id);
      saved.continuation = { token, state: "uncertain", error: errorMessage(error) };
      this.store.save("host_questions", saved);
      this.store.event(run.id, "host.question_dispatch_uncertain", { questionId: question.id, error: errorMessage(error) }, this.now());
    }
    return true;
  }

  private async failAttempt(attempt: Attempt, reason: string, retry: boolean): Promise<void> {
    // Fence writes before aborting. If the process dies here, reconcile finishes stopping.
    const current = this.store.attempt(attempt.id);
    if (!["preparing", "dispatching", "running", "awaiting_host"].includes(current.status) ||
      this.store.run(current.runId).status !== "running") return;
    current.status = "stopping";
    current.stopAction = retry ? "retry" : "fail";
    current.error = reason;
    this.store.save("attempts", current);
    if (attempt.sessionId && attempt.workspace) {
      await this.runtime.abort(attempt.workspace, attempt.sessionId);
      const observed = await this.runtime.inspect(attempt.workspace, attempt.sessionId);
      if (observed.state !== "idle") return;
    }
    const stopped = this.store.attempt(attempt.id);
    if (stopped.stopAction === "cancel") return;
    this.settleFailure(stopped, reason, retry);
  }

  private settleFailure(attempt: Attempt, reason: string, retry: boolean): void {
    const task = this.store.task(attempt.taskId);
    attempt.status = "failed";
    attempt.error = reason;
    task.checkpoint = attempt.checkpoint ?? task.checkpoint;
    task.status = retry && task.attemptCount < this.config.maxAttempts ? "queued" : "failed";
    this.store.transaction(() => {
      if (attempt.hostQuestionId) {
        const question = this.store.hostQuestion(attempt.hostQuestionId);
        if (["pending", "answered"].includes(question.state)) {
          question.state = "cancelled";
          this.store.save("host_questions", question);
          this.store.event(attempt.runId, "host.question_cancelled", { questionId: question.id }, this.now());
        }
      }
      this.store.save("attempts", attempt);
      this.store.save("tasks", task);
      this.store.event(attempt.runId, "attempt.failed", { attemptId: attempt.id, reason, retry: task.status === "queued" });
    });
    if (task.status === "failed") {
      const run = this.store.run(attempt.runId);
      const anotherPeerCanWork = run.input.execution === "peers" && run.phase === "working" &&
        task.role === "worker" && retry && this.store.tasks(run.id).some((t) =>
          t.role === "worker" && (t.status === "running" || (t.status === "queued" && t.attemptCount < this.config.maxAttempts)));
      if (!anotherPeerCanWork) this.block(run, reason);
    }
  }

  private async finish(original: Attempt, text: string): Promise<void> {
    let plan: ReturnType<typeof validatePlan> | null = null;
    let result: AgentResult;
    const task = this.store.task(original.taskId);
    const run = this.store.run(original.runId);
    try {
      const parsed = parseAgentJson(text);
      if (run.input.execution === "host" && original.hostRevision !== (run.hostRevision ?? 0)) {
        throw new Error("Host directions changed; read and acknowledge the current revision before submitting");
      }
      if (task.role === "commander") {
        plan = validatePlan(parsed);
        if (plan.tasks.some((t) => t.key === "__verify" || t.key === "plan")) throw new Error("Reserved task key");
        result = { outcome: "success", summary: "Plan accepted", evidence: [], facts: [] };
      } else result = resultSchema.parse(parsed);
      if (task.role === "verifier" && result.outcome === "success" && result.evidence.length === 0) {
        throw new Error("Independent verification must include evidence");
      }
    } catch (error) {
      await this.failAttempt(original, `Invalid agent result: ${errorMessage(error)}`, true);
      return;
    }
    if (result.outcome !== "success") {
      if (run.input.execution === "peers" && task.role === "verifier" && result.outcome === "failure") {
        await this.rejectCandidate(run, task, original, result);
        return;
      }
      original.result = result;
      original.checkpoint = result.checkpoint ?? original.checkpoint;
      task.result = result;
      this.store.save("attempts", original);
      this.store.save("tasks", task);
      await this.failAttempt(original, result.summary, result.outcome === "failure");
      return;
    }
    try {
      original.patchPath = await this.workspaces.capture(run, original, task.role !== "worker");
      const current = this.store.attempt(original.id);
      if (!["running", "dispatching"].includes(current.status) || this.store.run(run.id).status !== "running") return;
      current.patchPath = original.patchPath;
      this.store.save("attempts", current);
      if (task.role === "worker" && run.input.execution !== "peers") await this.workspaces.integrate(run, original);
      if (task.role === "verifier") run.patchPath = await this.workspaces.finalize(run);
    } catch (error) {
      await this.failAttempt(original, `Patch publication requires inspection: ${errorMessage(error)}`, false);
      return;
    }
    const attempt = this.store.attempt(original.id);
    if (!["running", "dispatching"].includes(attempt.status) || this.store.run(run.id).status !== "running") return;
    attempt.status = "succeeded";
    attempt.result = result;
    attempt.patchPath = original.patchPath;
    attempt.checkpoint = result.checkpoint ?? attempt.checkpoint;
    task.status = "succeeded";
    task.result = result;
    task.checkpoint = attempt.checkpoint ?? task.checkpoint;
    this.store.transaction(() => {
      this.store.save("attempts", attempt);
      this.store.save("tasks", task);
      for (const fact of result.facts) this.store.publish(attempt, {
        ...fact, kind: fact.kind === "verified" && task.role !== "verifier" ? "observation" : fact.kind,
      });
      this.store.publish(attempt, {
        title: task.title, summary: result.summary, evidence: result.evidence,
        kind: task.role === "verifier" ? "verified" : "observation",
      });
      if (plan) {
        for (const next of plan.tasks) this.store.save("tasks", this.newTask(run, next.key, "worker",
          next.title, next.instructions, next.dependsOn, next.acceptance, next.tier));
        run.phase = "working";
        this.store.save("runs", run);
      }
      if (task.role === "verifier") {
        run.status = "succeeded";
        run.result = run.assembledResult ? { ...result, summary: run.assembledResult.summary } : result;
        run.reason = null;
        this.store.save("runs", run);
      }
      if (run.input.execution === "peers" && task.role === "worker") {
        run.candidateAttemptId = attempt.id;
        run.candidateRound = (run.candidateRound ?? 0) + 1;
        run.phase = "verifying";
        this.markStopping(run, this.store.attempts(run.id).filter((a) => a.id !== attempt.id && activeAttempt.has(a.status)));
        this.store.save("runs", run);
        this.store.event(run.id, "peer.candidate_selected", { attemptId: attempt.id, round: run.candidateRound }, this.now());
      }
      this.store.event(run.id, "attempt.succeeded", { attemptId: attempt.id, role: task.role });
    });
  }

  private async rejectCandidate(run: Run, task: Task, attempt: Attempt, result: AgentResult): Promise<void> {
    let patchPath: string | null;
    try { patchPath = await this.workspaces.capture(run, attempt, true); }
    catch (error) {
      await this.failAttempt(attempt, `Read-only verification requires inspection: ${errorMessage(error)}`, false);
      return;
    }
    // Control calls can fence the verifier while capture is awaiting Git.
    if (this.store.run(run.id).status !== "running" ||
      !["running", "dispatching"].includes(this.store.attempt(attempt.id).status)) return;
    attempt = this.store.attempt(attempt.id);
    attempt.patchPath = patchPath;
    attempt.status = "failed";
    attempt.result = result;
    attempt.checkpoint = result.checkpoint ?? attempt.checkpoint;
    attempt.error = result.summary;
    task.status = "failed";
    task.result = result;
    task.checkpoint = attempt.checkpoint ?? task.checkpoint;
    this.store.transaction(() => {
      this.store.save("attempts", attempt);
      this.store.save("tasks", task);
      this.store.publish(attempt, { title: `Candidate ${run.candidateRound} rejected`, summary: result.summary,
        evidence: result.evidence, kind: "observation" });
      this.store.event(run.id, "peer.candidate_rejected", {
        attemptId: run.candidateAttemptId, verifierAttemptId: attempt.id,
        summary: result.summary, evidence: result.evidence,
      }, this.now());
      this.store.event(run.id, "attempt.failed", { attemptId: attempt.id, reason: result.summary, retry: false }, this.now());
      delete run.candidateAttemptId;
      if (run.assembledResult) {
        const rejected = new Set(result.rejectedKeys ?? []);
        run.rejectedContributions = [...new Set([...(run.rejectedContributions ?? []),
          ...this.contributions.active(run).filter((c) => rejected.has(c.key)).map((c) => c.id)])];
        delete run.assembledResult;
      }
      run.phase = "working";
      run.reason = null;
      for (const peer of this.store.tasks(run.id).filter((t) => t.role === "worker")) {
        if (peer.attemptCount < this.config.maxAttempts) {
          peer.status = "queued";
          peer.result = null;
        } else peer.status = "failed";
        this.store.save("tasks", peer);
      }
      this.store.save("runs", run);
    });
    if (!this.store.tasks(run.id).some((t) => t.role === "worker" && t.status === "queued")) {
      this.block(run, "Peer attempt limits exhausted after rejected candidate; inspect verification evidence");
    }
  }

  private markStopping(run: Run, attempts: Attempt[]): void {
    for (const attempt of attempts) {
      if (attempt.hostQuestionId) {
        const question = this.store.hostQuestion(attempt.hostQuestionId);
        if (["pending", "answered"].includes(question.state)) {
          question.state = "cancelled";
          this.store.save("host_questions", question);
          this.store.event(run.id, "host.question_cancelled", { questionId: question.id }, this.now());
        }
      }
      attempt.status = "stopping";
      attempt.stopAction = "cancel";
      attempt.error = run.reason;
      this.store.save("attempts", attempt);
    }
  }
  private block(run: Run, reason: string): void {
    run = this.store.run(run.id);
    if (terminalRun.has(run.status) || run.status === "paused") return;
    run.status = "blocked";
    run.reason = reason;
    this.store.transaction(() => {
      this.markStopping(run, this.store.attempts(run.id).filter((a) => activeAttempt.has(a.status)));
      this.store.save("runs", run);
      this.store.event(run.id, "run.blocked", { reason });
    });
  }
}
