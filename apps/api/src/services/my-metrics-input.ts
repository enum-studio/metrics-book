import { z } from "zod";

export const MY_METRICS_LIMIT = 25;
export const MY_METRICS_MAX_BYTES = 256 * 1024;
export const myMetricsInput = z.strictObject({
  compare: z.enum(["last_year", "previous_period", "none"]).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MY_METRICS_LIMIT)
    .default(MY_METRICS_LIMIT),
  cursor: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,8})$/u)
    .optional(),
});

// MCP sends both the structured answer and its text, where quotes are escaped again.
export function myMetricsBytes(answer: unknown): number {
  return Buffer.byteLength(
    JSON.stringify({
      structuredContent: answer,
      content: [{ type: "text", text: JSON.stringify(answer) }],
    }),
  );
}
