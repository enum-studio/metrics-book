import { z } from "zod";

/**
 * The rules an alerts request names, comma-separated: each name once, 1 to
 * 20 of them, each 1 to 128 characters.
 */
export const alertRuleNames = z
  .string()
  .max(2048)
  .transform((value) => [...new Set(value.split(","))])
  .pipe(z.array(z.string().min(1).max(128)).min(1).max(20));

/** The part an alerts block's line of a page read names. */
export const ALERTS_PART = "alerts";
