import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AttributeValue } from "../access/authorize.js";

/**
 * Root-owned in the api image, written at build from the deployed SHA's dbt
 * manifest and semantic files by metrics_book.sync_catalog, the reader mb check
 * uses (docs/decisions/reverse_etl.md). Jobs can write neither, so a jobs-saved
 * manifest never decides a field's mapping or classification.
 */
export const SYNC_CATALOG_FILE = "catalog/syncs.json";

const name = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const bounded = (minimum: number, maximum: number) =>
  z.number().int().min(minimum).max(maximum);
const entrySchema = z
  .object({
    name,
    principal: name,
    owner: z.string().max(256).optional(),
    purpose: z.string().max(240).nullable().optional(),
    /** Organizes the sync; never an access input. */
    labels: z.array(name).max(20).optional(),
    destination: name.optional(),
    mappings: z
      .array(z.object({ source: name, target: name }))
      .max(128)
      .optional(),
    model: z.string().regex(/^model\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
    trigger: z.enum(["after_publish", "manual"]),
    origin: z.string().max(265),
    columns: z.array(name).min(1).max(128),
    primary_key: z.array(name).min(1).max(10),
    fields: z
      .array(
        z
          .object({
            dataset: z.string().regex(/^(?!\.+$)[\w.-]{1,128}$/),
            column: name,
            field: z.string().min(1).max(256),
            restricted: z.boolean(),
            // Every policy tag the column carries through its column lineage.
            policy_tags: z.array(name).max(64),
            // Its tags whose mask cannot apply to the column, or undeclared.
            unfit: z.array(name).max(64),
          })
          .strict(),
      )
      .min(1)
      .max(1024),
    /** Tags this sync sends in the clear, after review and Cerbos. */
    unmask: z.array(name).max(32),
    /** Each carried tag's mask, from git: never from catalog_node. */
    policy_tags: z.record(
      name,
      z
        .object({
          mask: z.string().max(32),
          round_step: z
            .number()
            .int()
            .positive()
            .max(Number.MAX_SAFE_INTEGER)
            .nullable(),
        })
        .strict(),
    ),
    lease_seconds: bounded(1, 150),
    limits: z
      .object({
        max_rows: bounded(1, 2000),
        max_bytes: bounded(1, 524288),
        max_requests: bounded(1, 32),
        max_attempts_24h: bounded(1, 96),
        min_interval_seconds: bounded(900, 86400),
        max_bytes_24h: bounded(1, 67108864),
        timeout_seconds: bounded(1, 600),
      })
      .strict(),
  })
  .strict();
const catalogSchema = z
  .object({
    git_sha: z.string().regex(/^[0-9a-f]{40}$/),
    definition_digest: z.string().regex(/^[0-9a-f]{64}$/),
    syncs: z.array(entrySchema).max(100),
  })
  .strict();
export type SyncEntry = z.infer<typeof entrySchema>;
export type SyncCatalog = {
  git_sha: string;
  definition_digest: string;
  syncs: ReadonlyMap<string, SyncEntry>;
};

export function parseSyncCatalog(document: unknown): SyncCatalog {
  const parsed = catalogSchema.parse(document);
  const syncs = new Map(parsed.syncs.map((entry) => [entry.name, entry]));
  if (syncs.size !== parsed.syncs.length)
    throw new Error("sync catalog lists a sync twice");
  return {
    git_sha: parsed.git_sha,
    definition_digest: parsed.definition_digest,
    syncs,
  };
}

/** Read once at start; a missing or malformed catalog stops the sync service. */
export function loadSyncCatalog(projectRoot: string): SyncCatalog {
  const path = join(projectRoot, SYNC_CATALOG_FILE);
  return parseSyncCatalog(JSON.parse(readFileSync(path, "utf8")));
}

export type SyncSelection = {
  datasets: string[];
  restricted_fields: string[];
};
export type SelectionRefusal =
  "sync.mapping_invalid" | "sync.classification_invalid";

/**
 * Every declared column maps to exactly one semantic field of every dataset the
 * mart belongs to, and a restricted dataset's fields are all restricted.
 * Sharing a mart does not authorize a column no field exposes.
 */
export async function syncSelection(
  entry: SyncEntry,
  attributes: (
    dataset: string,
  ) => Promise<Record<string, AttributeValue> | null>,
): Promise<SyncSelection | SelectionRefusal> {
  const columns = new Set(entry.columns);
  if (
    columns.size !== entry.columns.length ||
    !entry.primary_key.every((key) => columns.has(key))
  )
    return "sync.mapping_invalid";
  const datasets = [...new Set(entry.fields.map((each) => each.dataset))];
  for (const dataset of datasets) {
    const mapped = entry.fields.filter((each) => each.dataset === dataset);
    const found = await attributes(dataset);
    // A field is restricted when its dataset's declared domain is; a dataset
    // without a declared domain counts as restricted.
    const restricted = found?.restricted;
    if (
      found === null ||
      typeof restricted !== "boolean" ||
      mapped.length !== columns.size ||
      new Set(mapped.map((each) => each.column)).size !== columns.size ||
      !mapped.every((each) => columns.has(each.column))
    )
      return "sync.mapping_invalid";
    if (
      (restricted || found.declared !== true) &&
      !mapped.every((each) => each.restricted)
    )
      return "sync.classification_invalid";
  }
  return {
    datasets,
    restricted_fields: [
      ...new Set(
        entry.fields
          .filter((each) => each.restricted)
          .map((each) => each.column),
      ),
    ],
  };
}
