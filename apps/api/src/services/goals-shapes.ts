import { z } from "zod";
import { GOAL_SORTS, SPLIT_SORTS } from "./goals-order.js";

const decimal = z.string().regex(/^-?[0-9]+(?:\.[0-9]+)?$/u);
export const goalDirection = z.enum([
  "higher_is_better",
  "lower_is_better",
  "in_band",
]);
export const goalTarget = z.strictObject({
  kind: z.enum(["budget", "level", "vs_last_year"]),
  value: decimal.nullable(),
});
export const statusRules = z.strictObject({
  at_risk: decimal,
  off_track: decimal,
  band: z.strictObject({ on_track: decimal, at_risk: decimal }),
});
export const planNode = z.strictObject({
  metric: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u),
  direction: goalDirection,
  target: goalTarget,
  get children() {
    return z.array(planNode);
  },
});
/** How the Goals screen first shows the gap to target; the reader can switch. */
export const targetGap = z.enum(["absolute", "percent"]);
export type TargetGap = z.infer<typeof targetGap>;
/** Where a plan opens its splits; the reader can sort by any number column. */
export const splitSort = z.enum(SPLIT_SORTS);
export const goalPlan = z.strictObject({
  year: z.number().int(),
  team: z.string().nullable(),
  title: z.string(),
  objective: z.string(),
  root: z.string(),
  file: z.string(),
  tree: planNode,
  guardrails: z.array(planNode),
  status: statusRules,
  /** Absent in a catalog baked before the key: the plan opens on percent. */
  target_gap: targetGap.optional(),
  /** Absent in a catalog baked before the key: splits keep their own order. */
  split_sort: splitSort.optional(),
});
export type GoalPlan = z.infer<typeof goalPlan>;
export type PlanNode = z.infer<typeof planNode>;
export type StatusRules = z.infer<typeof statusRules>;
export type GoalDirection = z.infer<typeof goalDirection>;
const splitEntry = z
  .string()
  .max(512)
  .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?:[a-z][a-z0-9_]*$/u);
export const goalsInput = z.strictObject({
  year: z.number().int().min(1000).max(9999).optional(),
  plan: z
    .string()
    .regex(/^(?:company|[a-z][a-z0-9_]*)$/u)
    .optional(),
  period: z
    .string()
    .regex(
      /^\d{4}(?:-Q[1-4]|-(?:0[1-9]|1[0-2]))?$/u,
      "Use a year, a quarter or a month, such as 2026, 2026-Q4 or 2026-12.",
    )
    .optional(),
  split: z.array(splitEntry).max(30).optional(),
  /** Order each level's rows by a column; without it the plan's own order, or its `split_sort` for splits. */
  sort: z
    .enum(GOAL_SORTS, "Use name, so_far, target, progress or landing.")
    .optional(),
  /** Only with `sort`: asc (the default) or desc; alone it is refused as goals.direction_without_sort. */
  direction: z.enum(["asc", "desc"]).optional(),
  /** What `sort: progress` reads: the pace for percent, the gap for absolute; the plan's `target_gap` by default. */
  gap: targetGap.optional(),
});
export type GoalsInput = z.infer<typeof goalsInput>;
export const goalNumbers = z.object({
  so_far: decimal.nullable(),
  target_to_date: decimal.nullable(),
  full_target: decimal.nullable(),
  pace: decimal.nullable(),
  /** So far minus target to date, in the metric's own unit; null without both. */
  gap: decimal.nullable(),
  landing: decimal.nullable(),
  last_year: decimal.nullable(),
  status: z.enum(["on_track", "at_risk", "off_track"]).nullable(),
});
// True when the caller may read the metric but not its numbers here, such as
// when row rules refuse the read. It never says why.
const unavailable = z.boolean();
// Says that no query answers these numbers right, because of a definition. A
// row rule can be one of the filters that make it so; the code does not say it.
const unavailableCode = z
  .enum(["records.split_binding_conflict", "measure_counts_two_ways"])
  .optional();
export const goalNode = goalNumbers
  .extend({
    unavailable,
    unavailable_code: unavailableCode,
    metric: z.object({
      key: z.string(),
      dataset: z.string(),
      name: z.string(),
      label: z.string().nullable(),
      unit: z.string().nullable(),
      format: z.string().nullable(),
      direction: goalDirection,
      owner: z
        .object({
          // Only a browser session and mb carry the email; MCP and other OAuth clients do not.
          email: z.string().optional(),
          name: z.string().nullable(),
          title: z.string().nullable(),
        })
        .nullable(),
    }),
    target: z.object({
      kind: goalTarget.shape.kind,
      level: decimal.nullable(),
      change: decimal.nullable(),
    }),
    split: z
      .object({
        dimensions: z.array(z.string()),
        entered_by: z.string().nullable(),
      })
      .nullable(),
    get children() {
      return z.array(goalNode);
    },
  })
  .meta({ id: "GoalNode" });
export type GoalNode = z.infer<typeof goalNode>;
export const goalsAnswer = z
  .object({
    plan: z.object({
      key: z.string(),
      year: z.number().int(),
      title: z.string(),
      objective: z.string(),
      file: z.string(),
      /** The gap the plan file opens on: its `target_gap`, percent when it says nothing. */
      target_gap: targetGap,
      /** Where the plan opens its splits; null when its file says nothing. */
      split_sort: splitSort.nullable(),
    }),
    /** The order the rows came in when one was applied, null for the plan's own. */
    sort: z
      .object({
        by: z.enum([...GOAL_SORTS, "gap"]),
        direction: z.enum(["asc", "desc", "worst_first"]),
        gap: targetGap,
        source: z.enum(["request", "plan"]),
      })
      .nullable(),
    plans: z.array(
      z.object({
        key: z.string(),
        title: z.string(),
        root: z.string().nullable(),
        yours: z.boolean(),
      }),
    ),
    period: z.object({
      key: z.string(),
      start: z.string(),
      end: z.string(),
      through: z.string().nullable(),
    }),
    status_rules: statusRules,
    summary: z.object({
      goals: z.number().int(),
      on_track: z.number().int(),
      at_risk: z.number().int(),
      off_track: z.number().int(),
      no_status: z.number().int(),
    }),
    tree: z.array(goalNode),
    guardrails: z.array(goalNode),
    splits: z.array(
      z.object({
        metric: z.string(),
        dimension: z.string(),
        /**
         * The field the split reads, as `model.field`: the shell's
         * `value_names` are by it. Left out of a withheld split.
         */
        field: z.string().optional(),
        budgeted: z.boolean(),
        unavailable,
        unavailable_code: unavailableCode,
        rows: z.array(goalNumbers.extend({ value: z.string() })),
      }),
    ),
    left_out: z.number().int(),
    csv_url: z.string(),
  })
  .meta({ id: "GoalsAnswer" });
export type GoalsAnswer = z.infer<typeof goalsAnswer>;
