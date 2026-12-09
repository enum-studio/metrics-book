import { z } from "zod";
import { WEEK_STARTS } from "./load.js";

/**
 * The brand document the api serves at /brand/brand.json, as loadBrand reads it
 * (mb build writes it). Keys the api does not read, such as the look's tokens,
 * pass through, so a client may rely on the keys named here and nothing else.
 * GET /api/v1/brand.schema.json serves this schema's JSON schema.
 */
export const brandDocumentSchema = z.looseObject({
  name: z.string().describe("The project's name."),
  modes: z
    .array(z.enum(["light", "dark"]))
    .min(1)
    .max(2)
    .describe("The colour modes the brand offers, each at most once."),
  default_mode: z.enum(["system", "light", "dark"]),
  font_files: z
    .array(z.string())
    .describe("The font files served under /brand/fonts/."),
  locale: z.string(),
  currency: z.string(),
  week_starts: z.enum(WEEK_STARTS),
  sign_in_line: z.string(),
  support: z
    .string()
    .describe("An https: or mailto: link, or an empty string."),
  own_logo: z
    .boolean()
    .optional()
    .describe("True when paths.logo is the project's own."),
  paths: z
    .record(z.string(), z.string())
    .describe(
      "Roles such as mark, mark_dark, logo and favicon, each a path under /brand/.",
    ),
  components: z.looseObject({}).optional(),
});
