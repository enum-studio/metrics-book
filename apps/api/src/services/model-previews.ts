import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { ReadPool } from "./catalog.js";
import { servedRun } from "./freshness.js";
import {
  decideColumns,
  maskedFields,
  withheldLineageFields,
  maskStoredCell,
  readColumnNodes,
} from "./model-column-masking.js";
import { catalogNames } from "./catalog-names.js";
import { withheldFields } from "./lineage-untagged.js";
import { visibleDatasets } from "./visibility.js";
import { MASKS } from "./masking.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import {
  authorizeModelPreviewDatasets,
  mayReadModelData,
  readModelPreviewMetadata,
  requireModelReadLock,
} from "./model-preview-access.js";
import {
  type DatasetCatalog,
  notFound,
  ServiceError,
  unavailable,
} from "./query.js";
import { z } from "zod";

const MAX_COLUMNS = 12;
export const modelPreviewName = z.string().regex(/^[a-z_][a-z0-9_]{0,127}$/u);
export const rawPreviewName = z
  .string()
  .regex(/^raw_[a-z_][a-z0-9_]{0,123}\.[a-z_][a-z0-9_]{0,127}$/u);
type PreviewKind = "dbt_model" | "raw_table";
const cell = z.union([z.string().max(512), z.number(), z.boolean(), z.null()]);
const modelPreviewRows = z.strictObject({
  columns: z.array(modelPreviewName).min(1).max(MAX_COLUMNS),
  rows: z.array(z.array(cell).max(MAX_COLUMNS)).max(50),
});
export const modelPreviewAnswer = modelPreviewRows
  .extend({
    captured_at: z.iso.datetime(),
    masked_fields: z
      .array(
        z.strictObject({
          field: modelPreviewName,
          tag: z.string(),
          // A denied column stays out of the preview, so deny never appears.
          mask: z.enum(MASKS).exclude(["deny"]),
        }),
      )
      .optional()
      .describe(
        "Columns this caller sees masked, one entry per masked policy tag, with the mask applied. Absent when nothing is masked.",
      ),
    withheld_fields: withheldFields,
  })
  .refine(
    (preview) =>
      new Set(preview.columns).size === preview.columns.length &&
      preview.rows.every((row) => row.length === preview.columns.length),
  );

type Deps = {
  pool: ReadPool;
  audit: AuditLog;
  catalog: DatasetCatalog;
  authorizer: Authorizer;
  gitSha: string;
  allowAnonymous: boolean;
  /** The HMAC key of sha256 masks; a keyed mask without it is unavailable. */
  maskingKey?: Buffer;
};

type Previewed = {
  answer: z.infer<typeof modelPreviewAnswer>;
  masking: MaskingAudit | undefined;
};

export function createModelPreviews(deps: Deps) {
  const { pool, audit, gitSha, allowAnonymous } = deps;

  async function read(
    principal: Principal,
    name: string,
    kind: PreviewKind,
  ): Promise<Previewed | null> {
    if (!mayReadModelData(principal, allowAnonymous)) return null;

    const client = await pool.connect();
    try {
      await client.query("begin isolation level repeatable read read only");
      // A publish or rollback can switch the warehouse before its app ledger
      // records the result. Exclude every build-lane writer while reading.
      await requireModelReadLock(client);
      const served = await servedRun(client);
      if (!served?.run_id) return null;
      const entry = await readModelPreviewMetadata(
        client,
        name,
        gitSha,
        served.run_id,
        principal.kind === "anonymous",
        kind,
      );
      if (!entry) return null;
      if (
        !(await authorizeModelPreviewDatasets(
          deps,
          client,
          principal,
          entry.datasets,
        ))
      )
        return null;
      const payload = await client.query<{ body: unknown }>(
        "select body from catalog_model_preview where model_id=$1",
        [`${kind}:${name}`],
      );
      const decoded = modelPreviewRows.safeParse(payload.rows[0]?.body);
      if (!decoded.success) return null;
      // Each column shows as its tags allow this reader: real, masked on the
      // server, or not at all. Stored rows are never masked.
      const stored = decoded.data;
      const { views, masking } = await decideColumns(
        deps,
        client,
        principal,
        stored.columns,
        await readColumnNodes(client, kind, name, stored.columns),
      );
      const shown = stored.columns.flatMap((column, index) => {
        const view = views.get(column);
        return view === undefined || view.access === "withheld" ? [] : [index];
      });
      if (shown.length === 0) return null;
      const columns = shown.map((index) => stored.columns[index] ?? "");
      const rows = stored.rows.map((row) =>
        shown.map((index) => {
          const cell = row[index] ?? null;
          const view = views.get(stored.columns[index] ?? "");
          return view?.access === "masked"
            ? maskStoredCell(cell, view, deps.maskingKey)
            : cell;
        }),
      );
      const masked = maskedFields(views);
      const withheld = await withheldLineageFields(views, async () =>
        catalogNames(client, [
          await visibleDatasets(deps.authorizer, deps.catalog, principal),
          [],
        ]),
      );
      const answer = modelPreviewAnswer.safeParse({
        columns,
        rows,
        captured_at: entry.captured_at.toISOString(),
        ...(masked.length > 0 && { masked_fields: masked }),
        ...(withheld.length > 0 && { withheld_fields: withheld }),
      });
      return answer.success ? { answer: answer.data, masking } : null;
    } finally {
      await client.query("rollback").then(
        () => {
          client.release();
        },
        (cause: unknown) => {
          client.release(
            cause instanceof Error ? cause : new Error(String(cause)),
          );
        },
      );
    }
  }

  return {
    async get(
      principal: Principal,
      name: string,
      requestId: string,
      kind: PreviewKind = "dbt_model",
    ) {
      const resource = { kind: "catalog", id: `${kind}:${name}:preview` };
      const result = await read(principal, name, kind).then(
        (payload) => ({ payload, error: null }),
        (cause: unknown) => ({
          payload: null,
          error: cause instanceof ServiceError ? cause : unavailable(cause),
        }),
      );
      const { payload: previewed, error } = result;
      const payload = previewed?.answer ?? null;
      await audit
        .record({
          principal,
          requestId,
          action: "query",
          resource,
          decision: payload === null ? "deny" : "allow",
          status: payload === null ? "denied" : "passed",
          ...(payload === null
            ? { reason: error?.code ?? "not_found" }
            : { rows: payload.rows.length }),
          ...(previewed?.masking && { masking: previewed.masking }),
        })
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      if (error !== null) throw error;
      if (payload === null) throw notFound("model_preview_not_found");
      return payload;
    },
  };
}
