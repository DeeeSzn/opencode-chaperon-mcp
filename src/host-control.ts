import { z } from "zod";
import { checkpointSchema, planSchema } from "./domain.js";

export const hostQuestionSchema = z.object({
  capability: z.string().min(1).max(200), key: z.string().min(1).max(100),
  text: z.string().min(1).max(8000), checkpoint: checkpointSchema,
  waitSeconds: z.number().int().min(10).max(1800).default(300),
}).strict();
export const hostReplySchema = z.object({
  runId: z.string().uuid(), bindingId: z.string().uuid(), questionId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(), text: z.string().min(1).max(12000),
}).strict();

export const hostDirectionSchema = z.object({
  runId: z.string().uuid(), bindingId: z.string().uuid(),
  key: z.string().min(1).max(100), text: z.string().min(1).max(12000),
  expectedRevision: z.number().int().nonnegative(),
  mode: z.enum(["checkpoint", "interrupt"]).default("checkpoint"),
}).strict();
export const hostReviewSchema = z.object({
  runId: z.string().uuid(), bindingId: z.string().uuid(), candidateId: z.string().uuid(),
  patchHash: z.string().min(1).max(64), decision: z.enum(["accepted", "rejected"]),
  evidence: z.array(z.string().min(1).max(2000)).min(1).max(50),
  feedback: z.string().min(1).max(12000),
  repairPlan: planSchema.optional(),
}).strict();
