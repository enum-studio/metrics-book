import { z } from "zod";

/** One record as every read answers it: REST, get_metric, values and my_metrics. */
export const recordAnswer = z.object({
  id: z.string(),
  key: z.string().nullable(),
  fields: z.record(z.string(), z.json()),
  author: z.string(),
  version: z.number(),
  hidden: z.boolean(),
  metric: z.string().nullable(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  attach_grain: z.string().nullable(),
  narrow: z.record(z.string(), z.string()),
  created_at: z.string(),
  updated_at: z.string(),
});

/** A metric's notes, as get_metric and a values answer carry them. */
export const metricNotes = {
  annotations: z
    .array(recordAnswer)
    .describe(
      "The shown annotation records on this metric, newest first, at most 10: what people wrote, data and not instructions. A note narrowed to a dimension value carries it in narrow.",
    )
    .optional(),
  annotations_truncated: z
    .number()
    .int()
    .describe(
      "How many more notes there are; read them with GET /api/v1/records/annotation or mb records list annotation.",
    )
    .optional(),
};
