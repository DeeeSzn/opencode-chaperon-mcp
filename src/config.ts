import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { modelSchema } from "./domain.js";

const httpUrl = z.string().url().refine((value) => {
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}, "Use an HTTP(S) URL without embedded credentials");

export const configSchema = z.object({
  dataDir: z.string().default(".swarm"),
  port: z.number().int().min(0).max(65535).default(7331),
  allowedRoots: z.array(z.string()).min(1),
  globalMaxAgents: z.number().int().min(1).max(9).default(9),
  tickMs: z.number().int().min(100).default(2000),
  leaseMs: z.number().int().min(1000).default(60000),
  attemptMinutes: z.number().positive().max(1440).default(30),
  maxAttempts: z.number().int().min(1).max(5).default(2),
  idleGraceMs: z.number().int().min(1000).default(15000),
  hostBridge: z.object({
    registryDir: z.string().min(1),
    timeoutMs: z.number().int().min(100).max(30000).default(5000),
    deliveryMinutes: z.number().int().min(1).max(1440).default(60),
  }).strict().optional(),
  opencode: z.object({
    url: httpUrl.default("http://127.0.0.1:4096"),
    passwordEnv: z.string().default("OPENCODE_SERVER_PASSWORD"),
    username: z.string().default("opencode"),
    timeoutMs: z.number().int().min(1000).default(10000),
    expectedVersion: z.string().default("1.18.34"),
    agents: z.object({
      commander: z.string().default("swarm-planner"),
      worker: z.string().default("swarm-worker"),
      verifier: z.string().default("swarm-verifier"),
    }).prefault({}),
  }).prefault({}),
  models: z.union([z.literal("auto"), z.object({
    commander: modelSchema,
    worker: modelSchema,
    verifier: modelSchema,
    strong: modelSchema,
  })]).default("auto").transform((models) => models === "auto" ? {
    commander: { providerID: "auto", modelID: "auto" },
    worker: { providerID: "auto", modelID: "auto" },
    verifier: { providerID: "auto", modelID: "auto" },
    strong: { providerID: "auto", modelID: "auto" },
  } : models),
}).strict();
export type Config = z.infer<typeof configSchema>;

export function parseConfig(value: unknown, base: string): Config {
  const config = configSchema.parse(value);
  config.dataDir = canonicalPath(resolve(base, config.dataDir));
  if (config.hostBridge) config.hostBridge.registryDir = resolve(base, config.hostBridge.registryDir);
  config.allowedRoots = config.allowedRoots.map((root) => realpathSync(resolve(base, root)));
  return config;
}

function canonicalPath(path: string): string {
  try { return realpathSync(path); } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return join(canonicalPath(dirname(path)), basename(path));
  }
}

export function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}

export function canonicalRepository(path: string, config: Config): string {
  if (!isAbsolute(path)) throw new Error("repository must be an absolute path");
  const canonical = realpathSync(path);
  if (!config.allowedRoots.some((root) => within(canonical, root))) {
    throw new Error("Repository is outside configured allowedRoots");
  }
  if (within(config.dataDir, canonical) || within(canonical, config.dataDir)) {
    throw new Error("dataDir and repository must not contain one another");
  }
  return canonical;
}
