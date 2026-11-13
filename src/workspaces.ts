import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile, rm, stat, open } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Attempt, HostCandidate, Run } from "./domain.js";

const exec = promisify(execFile);
export interface Workspaces {
  initialize(run: Run): Promise<{ baseCommit: string | null; integrationPath: string }>;
  prepare(run: Run, attempt: Attempt): Promise<{ path: string; baselineTree: string | null }>;
  capture(run: Run, attempt: Attempt, readOnly: boolean): Promise<string | null>;
  integrate(run: Run, attempt: Attempt): Promise<void>;
  finalize(run: Run): Promise<string | null>;
  candidate(run: Run, id: string): Promise<Pick<HostCandidate, "tree" | "patchPath" | "patchHash">>;
  validateCandidate(run: Run, candidate: HostCandidate): Promise<void>;
  applyAccepted(run: Run, candidate: HostCandidate): Promise<void>;
}

export class GitWorkspaces implements Workspaces {
  constructor(private readonly root: string) {}

  private async git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<string> {
    const execution = exec("git", ["--no-pager", ...args], {
      cwd, env: env ?? process.env, maxBuffer: 32 * 1024 * 1024, timeout: 60000,
    });
    if (input !== undefined) execution.child.stdin!.end(input);
    const { stdout } = await execution;
    return stdout;
  }
  private directory(runId: string): string { return join(this.root, "runs", runId); }

  private async exists(path: string): Promise<boolean> {
    try { await stat(path); return true; } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    }
  }

  private async validateWorktree(repo: string, path: string): Promise<string> {
    const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    if ((await this.git(repo, common)).trim() !== (await this.git(path, common)).trim()) {
      throw new Error("Existing worktree belongs to another repository");
    }
    return (await this.git(path, ["rev-parse", "HEAD"])).trim();
  }

  async initialize(run: Run): Promise<{ baseCommit: string | null; integrationPath: string }> {
    if (run.input.mode === "research") return { baseCommit: null, integrationPath: run.input.repository };
    const repo = run.input.repository;
    const top = (await this.git(repo, ["rev-parse", "--show-toplevel"])).trim();
    if (top !== repo) throw new Error("Code mode requires the Git repository root");
    const path = join(this.directory(run.id), "integration");
    if (await this.exists(path)) {
      return { baseCommit: await this.validateWorktree(repo, path), integrationPath: path };
    }
    if ((await this.git(repo, ["status", "--porcelain"])).trim()) {
      throw new Error("Code mode requires a clean repository; commit or stash your changes first");
    }
    const baseCommit = (await this.git(repo, ["rev-parse", "HEAD"])).trim();
    await mkdir(this.directory(run.id), { recursive: true, mode: 0o700 });
    await this.git(repo, ["worktree", "add", "--detach", path, baseCommit]);
    return { baseCommit, integrationPath: path };
  }

  private async snapshot(path: string): Promise<string> {
    const index = join(this.root, `index-${randomUUID()}`);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    try {
      await this.git(path, ["read-tree", "HEAD"], env);
      await this.git(path, ["add", "-A"], env);
      return (await this.git(path, ["write-tree"], env)).trim();
    } finally {
      await rm(index, { force: true });
      await rm(`${index}.lock`, { force: true });
    }
  }

  async candidate(run: Run, id: string): Promise<Pick<HostCandidate, "tree" | "patchPath" | "patchHash">> {
    if (run.input.mode !== "code") {
      return { tree: null, patchPath: null, patchHash: createHash("sha256").update(id).digest("hex") };
    }
    if (!run.integrationPath || !run.baseCommit) throw new Error("Missing integration workspace");
    const tree = await this.snapshot(run.integrationPath);
    const patch = await this.git(run.integrationPath, ["diff", "--binary", run.baseCommit, tree]);
    const patchPath = join(this.directory(run.id), `candidate-${id}.patch`);
    await writeFile(patchPath, patch, { flag: "wx", mode: 0o600 });
    return { tree, patchPath, patchHash: createHash("sha256").update(patch).digest("hex") };
  }

  async validateCandidate(run: Run, candidate: HostCandidate): Promise<void> {
    if (run.input.mode !== "code") return;
    if (!candidate.patchPath || !candidate.tree || !run.integrationPath || !run.baseCommit) {
      throw new Error("Missing pinned candidate");
    }
    if (createHash("sha256").update(await readFile(candidate.patchPath)).digest("hex") !== candidate.patchHash) {
      throw new Error("Candidate patch changed since publication");
    }
    if ((await this.git(run.integrationPath, ["rev-parse", "HEAD"])).trim() !== run.baseCommit ||
      await this.snapshot(run.integrationPath) !== candidate.tree) {
      throw new Error("Candidate workspace changed since publication");
    }
    const expectedPatch = await this.git(run.integrationPath, ["diff", "--binary", run.baseCommit, candidate.tree]);
    if (createHash("sha256").update(expectedPatch).digest("hex") !== candidate.patchHash) {
      throw new Error("Candidate patch does not match pinned tree");
    }
  }

  async applyAccepted(run: Run, candidate: HostCandidate): Promise<void> {
    if (run.input.mode !== "code" || candidate.decision !== "accepted") throw new Error("Only accepted code candidates can be applied");
    await this.validateCandidate(run, candidate);
    if (!candidate.tree || !candidate.patchPath || !run.baseCommit) throw new Error("Missing accepted snapshot");
    const patch = await readFile(candidate.patchPath, "utf8");
    if (createHash("sha256").update(patch).digest("hex") !== candidate.patchHash) throw new Error("Candidate patch changed before application");
    const repo = run.input.repository;
    const common = (await this.git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    const lockPath = join(common, "opencode-swarm-apply.lock");
    const lock = await open(lockPath, "wx", 0o600);
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid, candidateId: candidate.id }));
      const receiptPath = join(this.directory(run.id), `candidate-${candidate.id}-apply.json`);
      const intent = { baseCommit: run.baseCommit, tree: candidate.tree, patchHash: candidate.patchHash };
      let replay = false;
      try {
        const previous: unknown = JSON.parse(await readFile(receiptPath, "utf8"));
        if (JSON.stringify(previous) !== JSON.stringify(intent)) throw new Error("Application receipt mismatch");
        replay = true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      if ((await this.git(repo, ["rev-parse", "--show-toplevel"])).trim() !== repo ||
        (await this.git(repo, ["rev-parse", "HEAD"])).trim() !== run.baseCommit) {
        throw new Error("Destination HEAD changed since assignment");
      }
      const tree = await this.snapshot(repo);
      const indexTree = (await this.git(repo, ["write-tree"])).trim();
      if (replay && tree === candidate.tree && indexTree === candidate.tree) return;
      if ((await this.git(repo, ["status", "--porcelain", "--untracked-files=all"])).trim()) {
        throw new Error("Destination has local changes; nothing was applied");
      }
      const baseTree = (await this.git(repo, ["rev-parse", `${run.baseCommit}^{tree}`])).trim();
      if (tree !== baseTree || indexTree !== baseTree) throw new Error("Destination is not the expected baseline");
      const modes = await this.git(repo, ["diff", "--raw", run.baseCommit, candidate.tree]);
      if (/^:(?:120000|160000) |^:\d+ (?:120000|160000) /m.test(modes)) {
        throw new Error("Automatic application of symlink/submodule changes is not supported");
      }
      if (!replay) await writeFile(receiptPath, JSON.stringify(intent), { flag: "wx", mode: 0o600 });
      if (patch.trim()) {
        // --index checks both the index and worktree; default apply is all-or-nothing.
        await this.git(repo, ["apply", "--check", "--index", "--binary", "-"], undefined, patch);
        await this.git(repo, ["apply", "--index", "--binary", "-"], undefined, patch);
      }
      if (await this.snapshot(repo) !== candidate.tree ||
        (await this.git(repo, ["write-tree"])).trim() !== candidate.tree ||
        (await this.git(repo, ["rev-parse", "HEAD"])).trim() !== run.baseCommit) {
        throw new Error("Destination changed during application; inspect before retrying (no automatic rollback)");
      }
    } finally {
      await lock.close();
      await rm(lockPath);
    }
  }

  private async apply(path: string, patch: string): Promise<void> {
    if (!(await readFile(patch, "utf8")).trim()) return;
    await this.git(path, ["apply", "--check", "--binary", patch]);
    await this.git(path, ["apply", "--binary", patch]);
  }

  async prepare(run: Run, attempt: Attempt): Promise<{ path: string; baselineTree: string | null }> {
    if (run.input.mode === "research") return { path: run.input.repository, baselineTree: null };
    if (!run.baseCommit || !run.integrationPath) throw new Error("Run has no integration workspace");
    const path = join(this.directory(run.id), attempt.id);
    const receiptPath = join(this.directory(run.id), `${attempt.id}-prepare.json`);
    const schema = z.object({ tree: z.string() }).strict();
    let receipt: z.infer<typeof schema>;
    try {
      receipt = schema.parse(JSON.parse(await readFile(receiptPath, "utf8")) as unknown);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      receipt = { tree: await this.snapshot(run.integrationPath) };
      await writeFile(receiptPath, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
    }
    if (!await this.exists(path)) await this.git(run.input.repository, ["worktree", "add", "--detach", path, run.baseCommit]);
    if (await this.validateWorktree(run.input.repository, path) !== run.baseCommit) {
      throw new Error("Prepared worktree HEAD changed");
    }
    const current = await this.snapshot(path);
    if (current === receipt.tree) return { path, baselineTree: receipt.tree };
    const baseTree = (await this.git(path, ["rev-parse", `${run.baseCommit}^{tree}`])).trim();
    if (current !== baseTree) throw new Error("Prepared worktree has unexpected partial changes; inspect it");
    const inputPatch = join(this.directory(run.id), `${attempt.id}-input.patch`);
    await writeFile(inputPatch, await this.git(run.integrationPath, ["diff", "--binary", run.baseCommit, receipt.tree]), { mode: 0o600 });
    await this.apply(path, inputPatch);
    if (await this.snapshot(path) !== receipt.tree) throw new Error("Prepared snapshot mismatch");
    return { path, baselineTree: receipt.tree };
  }

  async capture(run: Run, attempt: Attempt, readOnly: boolean): Promise<string | null> {
    if (run.input.mode !== "code") return null;
    if (!attempt.workspace || !attempt.baselineTree || !run.baseCommit) throw new Error("Missing attempt workspace snapshot");
    if ((await this.git(attempt.workspace, ["rev-parse", "HEAD"])).trim() !== run.baseCommit) {
      throw new Error("Worker changed Git HEAD; preserve worktree for manual inspection");
    }
    const output = await this.snapshot(attempt.workspace);
    const patch = join(this.directory(run.id), `${attempt.id}.patch`);
    const diff = await this.git(attempt.workspace, ["diff", "--binary", attempt.baselineTree, output]);
    if (readOnly && diff.trim()) throw new Error("Read-only agent modified its worktree");
    await writeFile(patch, diff, { mode: 0o600 });
    return patch;
  }

  async integrate(run: Run, attempt: Attempt): Promise<void> {
    if (!attempt.patchPath || !run.integrationPath) return;
    if (!(await readFile(attempt.patchPath, "utf8")).trim()) return;
    const receiptPath = join(this.directory(run.id), `${attempt.id}-integration.json`);
    const schema = z.object({ before: z.string(), after: z.string() }).strict();
    let receipt: z.infer<typeof schema>;
    try {
      receipt = schema.parse(JSON.parse(await readFile(receiptPath, "utf8")) as unknown);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const before = await this.snapshot(run.integrationPath);
      const index = join(this.root, `index-${randomUUID()}`);
      const env = { ...process.env, GIT_INDEX_FILE: index };
      try {
        await this.git(run.integrationPath, ["read-tree", before], env);
        await this.git(run.integrationPath, ["apply", "--cached", "--binary", attempt.patchPath], env);
        const after = (await this.git(run.integrationPath, ["write-tree"], env)).trim();
        receipt = { before, after };
        // Write the expected trees before changing files; replay can detect prior application.
        await writeFile(receiptPath, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
      } finally {
        await rm(index, { force: true });
        await rm(`${index}.lock`, { force: true });
      }
    }
    const current = await this.snapshot(run.integrationPath);
    if (current === receipt.after) return;
    if (current !== receipt.before) throw new Error("Integration tree changed; inspect overlapping changes before retry");
    await this.apply(run.integrationPath, attempt.patchPath);
    if (await this.snapshot(run.integrationPath) !== receipt.after) throw new Error("Integration result does not match expected tree");
  }

  async finalize(run: Run): Promise<string | null> {
    if (run.input.mode !== "code") return null;
    if (!run.integrationPath || !run.baseCommit) throw new Error("Missing integration workspace");
    const tree = await this.snapshot(run.integrationPath);
    const patch = join(this.directory(run.id), "final.patch");
    await writeFile(patch, await this.git(run.integrationPath, ["diff", "--binary", run.baseCommit, tree]), { mode: 0o600 });
    return patch;
  }
}
