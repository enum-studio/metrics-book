import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// What metrics_book/secret_catalog.py writes: names and what git says about
// them, never a value.
const catalog = z.object({
  secrets: z.array(
    z.object({
      /** Its place in the file, from 1. The commit fixes it, so it stands for the name in a log. */
      position: z.int().positive(),
      name: z.string(),
      description: z.string(),
      how_to_get: z.string(),
      required: z.boolean(),
      rotate_days: z.int().positive(),
      containers: z.array(z.string()),
      /** "host" for what never reaches a container's environment, else "". */
      held_by: z.string(),
      hint_allowed: z.boolean(),
      origin: z.enum(["core", "project"]),
      area: z.string(),
      used_by: z.array(z.string()),
    }),
  ),
});
export type CatalogSecret = z.infer<typeof catalog>["secrets"][number];

/** The secrets mb build listed in this image. Throws when the list is missing or malformed. */
export function readSecretCatalog(projectRoot: string): CatalogSecret[] {
  return catalog.parse(
    JSON.parse(readFileSync(join(projectRoot, "catalog/secrets.json"), "utf8")),
  ).secrets;
}
