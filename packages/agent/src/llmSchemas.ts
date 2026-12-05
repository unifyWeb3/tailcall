// Output schemas of the three LLM steps. Each is strict (no extra fields) and sent to the model as
// JSON Schema; the reply is validated again here, so a model that ignores the schema is caught.
import { z } from "zod";
import { EXTRA_NAMES, PLANNER_MAX_EXTRAS } from "./endpoints.js";

export const RULE_NAMES = ["LP_HOLD_1H", "NO_CRASH_1H"] as const;
export type RuleName = (typeof RULE_NAMES)[number];

export const plannerSchema = z
  .object({
    requests: z
      .array(z.object({ name: z.enum(EXTRA_NAMES as [string, ...string[]]), why: z.string().max(120) }).strict())
      .max(PLANNER_MAX_EXTRAS),
  })
  .strict();
export type PlannerOutput = z.infer<typeof plannerSchema>;

export const claimSchema = z
  .object({
    /** Name of one feature in <features>; code resolves it to its evidence (raw) or recomputes it (derived). */
    feature: z.string().min(1).max(64),
    text: z.string().min(1).max(200),
    asserted_value: z.string().min(1).max(64),
    comparator: z.enum(["eq", "gte", "lte"]),
    tolerance: z.string().max(16),
  })
  .strict();
export type Claim = z.infer<typeof claimSchema>;

export const analystSchema = z
  .object({
    calls: z.array(z.object({ rule: z.enum(RULE_NAMES), p_bps: z.number().int().min(100).max(9900) }).strict()).min(1).max(2),
    claims: z.array(claimSchema).max(8),
    summary: z.string().max(400),
  })
  .strict();
export type AnalystOutput = z.infer<typeof analystSchema>;

export const skepticSchema = z
  .object({
    verdicts: z.array(z.object({ rule: z.enum(RULE_NAMES), veto: z.boolean(), reason: z.string().max(300) }).strict()).min(1).max(2),
  })
  .strict();
export type SkepticOutput = z.infer<typeof skepticSchema>;

export const jsonSchemaOf = (s: z.ZodType): Record<string, unknown> => {
  const j = z.toJSONSchema(s) as Record<string, unknown>;
  delete j["$schema"];
  return j;
};
