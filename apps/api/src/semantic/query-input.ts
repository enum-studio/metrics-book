import { z } from "zod";

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim() !== "" && value.isWellFormed());
export const queryTransforms = z.strictObject({
  filters: z
    .array(
      z.strictObject({
        field: text(1024),
        operator: text(64),
        values: z
          .array(z.union([z.string().max(100_000), z.boolean()]))
          .max(1000),
        modifier: text(64).optional(),
        aggregation: text(64).optional(),
      }),
    )
    .max(100),
  conditions: z.array(z.strictObject({ expr: text(100_000) })).max(100),
  sorts: z
    .array(
      z.strictObject({ field: text(1024), direction: z.enum(["asc", "desc"]) }),
    )
    .max(100),
  dateDrills: z
    .array(z.strictObject({ field: text(1024), grain: text(64) }))
    .max(100),
});
export type QueryTransforms = z.infer<typeof queryTransforms>;
