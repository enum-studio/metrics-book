import type { ServiceCode } from "./codes.js";
import { SYNC_CODES } from "./sync-codes.js";
import { z } from "zod";
import type { Authorizer, AccessResource } from "../access/authorize.js";
import type { ProjectAccess } from "../access/project-access.js";
import { resolveSyncPrincipal } from "../access/sync-principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { enqueueManualSync, SyncOperationError } from "../db/sync-grants.js";
import type { DeadlinedPool } from "./deadlined-pool.js";
import { servedRun } from "./freshness.js";
import { queueCredentialAllowed } from "./ops-action.js";
import type { OpsAction, OpsContext } from "./ops-contracts.js";
import {
  notFound,
  ServiceError,
  unavailable,
  type DatasetCatalog,
} from "./query.js";
import {
  syncSelection,
  type SyncCatalog,
  type SyncEntry,
} from "./sync-project.js";

const count = z.number().int().nonnegative();
const pair = z.tuple([z.string(), z.string()]);
export const syncPreview = z
  .object({
    rows: count,
    bytes: count,
    requests: count,
    callback_requests: count,
    reserve: count,
    fields: z.array(pair),
    types: z.array(pair),
    callback_sizes: z.array(count),
    omitted_rows: count,
    truncated: z.boolean(),
  })
  .strip()
  .meta({ id: "SyncPreview" });
const DIGEST_SUGGESTION =
  "Wait for a publish from the deployed commit, then rerun.";
const DEFINITION_SUGGESTION =
  "Resolve the retained delivery before changing its binding.";
export const syncRequest = z
  .object({
    sync_name: z.string().nullable(),
    /** The sync's labels (labels.yml): they organize, never decide access. */
    labels: z.array(z.string()),
    origin: z.string().nullable(),
    request_id: z.uuid().nullable(),
    run_id: z.uuid().nullable(),
    source_run_id: z.uuid().nullable(),
    status: z
      .enum(["queued", "running", "passed", "failed", "skipped"])
      .nullable(),
    rows: count.nullable(),
    bytes: count.nullable(),
    requests: count.nullable(),
    attempted_requests: count.nullable(),
    attempted_bytes: count.nullable(),
    acknowledged_rows: count.nullable(),
    pending: z.boolean().nullable(),
    possible_ambiguity: z.boolean().nullable(),
    ambiguous: z.boolean().nullable(),
    observed: z.literal(false),
    reason: z.literal(
      "dlt state is private to the jobs host; run mb sync status on that host to observe it",
    ),
    discard_preview: z
      .object({
        failed_run_id: z.uuid(),
        packages: count.max(4096),
        files: count.max(4096),
        bytes: count.max(67108864),
      })
      .nullable(),
    preview: syncPreview.nullable(),
    code: z.string().nullable(),
    suggestion: z
      .enum([DIGEST_SUGGESTION, DEFINITION_SUGGESTION])
      .nullable()
      .default(null),
  })
  .meta({ id: "SyncRequest" });
export const syncRunBody = z
  .strictObject({
    source_run_id: z.uuid().optional(),
    resume: z.uuid().optional(),
    dry_run: z.boolean().default(false),
    preview_rows: count.default(0),
  })
  .meta({ id: "SyncRunBody" });
export const syncDiscardBody = z
  .strictObject({ expect: z.uuid(), dry_run: z.boolean().default(false) })
  .meta({ id: "SyncDiscardBody" });
export type SyncRequests = ReturnType<typeof createSyncRequests>;
const missing = () => notFound("ops_not_found");
const failure = (
  code: ServiceCode,
  field: string,
  rule: string,
  status: 400 | 403 | 409 | 503 = 400,
) =>
  new ServiceError(status, code, rule, undefined, {
    field,
    rule,
    suggestion:
      "Inspect mb sync status before requesting an explicit resume or discard.",
  });
const latest = `select request.id as request_id, request.run_id, request.args->>'source_run_id' as source_run_id,
  coalesce(run.status,'queued') as status, request.args->>'mode' as mode,
  step.detail, step.detail->>'refusal_reason' as refusal_reason from job_request request left join run on run.id=request.run_id
  left join lateral (select detail from run_step where run_id=run.id
    and kind in ('sync_extract','sync_send') order by id desc limit 1) step on true
  where request.job='sync' and request.args->>'sync_name'=$1
  order by request.requested_at desc,request.id desc limit 1`;
const stored = z.object({
  request_id: z.uuid(),
  run_id: z.uuid().nullable(),
  source_run_id: z.uuid(),
  status: z.enum(["queued", "running", "passed", "failed", "skipped"]),
  mode: z.string().nullable(),
  detail: z.unknown(),
  refusal_reason: z.string().nullable(),
});
const counters = z
  .object({
    rows: count.optional(),
    bytes: count.optional(),
    requests: count.optional(),
    attempted_requests: count.nullish(),
    attempted_bytes: count.nullish(),
    acknowledged_rows: count.nullish(),
    code: z.enum(SYNC_CODES).nullish().catch(null),
  })
  .strip();
const empty = (entry: SyncEntry) => ({
  sync_name: entry.name,
  origin: entry.origin,
  labels: entry.labels ?? [],
  request_id: null,
  run_id: null,
  source_run_id: null,
  status: null,
  rows: null,
  bytes: null,
  requests: null,
  attempted_requests: null,
  attempted_bytes: null,
  acknowledged_rows: null,
  pending: null,
  possible_ambiguity: null,
  ambiguous: null,
  observed: false,
  reason:
    "dlt state is private to the jobs host; run mb sync status on that host to observe it",
  discard_preview: null,
  preview: null,
  code: null,
  suggestion: null,
});

export function createSyncRequests(deps: {
  pool: DeadlinedPool;
  act: OpsAction;
  authorizer: Authorizer;
  audit: AuditLog;
  access: ProjectAccess;
  datasets: DatasetCatalog;
  catalog: SyncCatalog;
}) {
  async function visible(
    context: OpsContext,
    name: string,
    preview = false,
  ): Promise<SyncEntry | null> {
    const entry = deps.catalog.syncs.get(name);
    if (!entry) return null;
    const selection = await syncSelection(entry, (dataset) =>
      deps.datasets.attributes(dataset),
    );
    if (typeof selection === "string") return null;
    const resources: AccessResource[] = [];
    for (const id of selection.datasets) {
      const attr = await deps.datasets.attributes(id);
      if (!attr) return null;
      resources.push({ kind: "dataset", id, attr });
    }
    const sync: AccessResource = {
      kind: "sync",
      id: entry.name,
      attr: {
        operation: preview ? "preview" : "send",
        trigger: entry.trigger,
        origin: entry.origin,
        fields: entry.columns,
        datasets: selection.datasets,
        restricted: selection.restricted_fields.length > 0,
        restricted_fields: selection.restricted_fields,
      },
    };
    const callerResources = preview ? [...resources, sync] : resources;
    const caller = await deps.authorizer.authorize(
      context.principal,
      preview ? { dataset: ["query"], sync: ["preview"] } : "query",
      callerResources,
    );
    for (const [index, resource] of callerResources.entries())
      await deps.audit.record({
        ...context,
        action: preview ? "preview" : "query",
        resource:
          resource.kind === "sync" ? { kind: "ops", id: entry.name } : resource,
        ...(resource.kind === "dataset" ? { dataset: resource.id } : {}),
        decision: caller[index] === true ? "allow" : "deny",
        status: caller[index] === true ? "decided" : "forbidden",
      });
    if (!caller.every(Boolean)) return null;
    return entry;
  }
  async function eligible(context: OpsContext, entry: SyncEntry) {
    const principal = resolveSyncPrincipal(deps.access, entry.principal);
    if (!principal) throw missing();
    const selection = await syncSelection(entry, (id) =>
      deps.datasets.attributes(id),
    );
    if (typeof selection === "string") throw missing();
    const resources: AccessResource[] = [];
    for (const id of selection.datasets) {
      const attr = await deps.datasets.attributes(id);
      if (!attr) throw missing();
      resources.push({ kind: "dataset", id, attr });
    }
    resources.push({
      kind: "sync",
      id: entry.name,
      attr: {
        operation: "send",
        trigger: entry.trigger,
        origin: entry.origin,
        fields: entry.columns,
        datasets: selection.datasets,
        restricted: selection.restricted_fields.length > 0,
        restricted_fields: selection.restricted_fields,
      },
    });
    const decisions = await deps.authorizer.authorize(
      principal,
      { dataset: ["query"], sync: ["send"] },
      resources,
    );
    for (const [index, resource] of resources.entries())
      await deps.audit.record({
        ...context,
        principal,
        action: resource.kind === "sync" ? "send" : "query",
        resource:
          resource.kind === "sync" ? { kind: "ops", id: entry.name } : resource,
        ...(resource.kind === "dataset" ? { dataset: resource.id } : {}),
        decision: decisions[index] === true ? "allow" : "deny",
        status: decisions[index] === true ? "decided" : "forbidden",
      });
    if (!decisions.every(Boolean)) throw missing();
  }
  return {
    list: (context: OpsContext) =>
      deps.act(context, "read", "sync_list", async () => {
        const names: string[] = [];
        for (const name of deps.catalog.syncs.keys())
          if (await visible(context, name)) names.push(name);
        return { syncs: names.sort() };
      }),
    status: (context: OpsContext, name: string) =>
      deps.act(context, "read", "sync_status", async () => {
        const entry = await visible(context, name);
        if (!entry) throw missing();
        const row: unknown = (
          await deps.pool.query<{ [key: string]: unknown }>(latest, [name])
        ).rows[0];
        if (!row) return empty(entry);
        const parsed = stored.parse(row);
        const measured = counters.safeParse(parsed.detail);
        const preview =
          parsed.mode === "preview" && parsed.status === "passed"
            ? syncPreview.safeParse(parsed.detail)
            : null;
        return syncRequest.parse({
          ...empty(entry),
          ...parsed,
          ...(measured.success ? measured.data : {}),
          suggestion:
            measured.success && measured.data.code === "sync.definition_changed"
              ? parsed.refusal_reason === "definition_digest"
                ? DIGEST_SUGGESTION
                : DEFINITION_SUGGESTION
              : null,
          preview: preview?.success ? preview.data : null,
          discard_preview:
            parsed.mode === "discard" && parsed.status === "passed"
              ? z
                  .object({
                    discard_preview: syncRequest.shape.discard_preview
                      .optional()
                      .default(null),
                  })
                  .parse(parsed.detail).discard_preview
              : null,
        });
      }),
    enqueue: (
      context: OpsContext,
      name: string,
      input: unknown,
      discard: boolean,
      address: string | null,
    ) =>
      deps.act(context, "queue", "sync_request", async () => {
        if (
          context.principal.kind !== "person" ||
          !context.principal.connection ||
          !queueCredentialAllowed(context.principal)
        )
          throw failure(
            "forbidden",
            "credential",
            "A person needs ops write permission.",
            403,
          );
        const body = (discard ? syncDiscardBody : syncRunBody).safeParse(input);
        if (!body.success)
          throw failure(
            "sync.invalid",
            "body",
            "Use only the documented sync request fields.",
          );
        const value = body.data;
        if ("preview_rows" in value && value.preview_rows !== 0)
          throw failure(
            "sync.preview_local_only",
            "preview_rows",
            "Remote previews contain no row values.",
          );
        const entry = await visible(context, name, value.dry_run && !discard);
        if (!entry) throw missing();
        await eligible(context, entry);
        if (discard) {
          const [allowed] = await deps.authorizer.authorize(
            context.principal,
            "discard",
            [{ kind: "ops", id: "sync_discard", attr: {} }],
          );
          await deps.audit.record({
            ...context,
            action: "discard",
            resource: { kind: "ops", id: "sync_discard" },
            decision: allowed ? "allow" : "deny",
            status: allowed ? "decided" : "forbidden",
          });
          if (!allowed)
            throw failure(
              "forbidden",
              "permission",
              "Discard requires ops/discard.",
              403,
            );
        }
        const failed = "expect" in value ? value.expect : value.resume;
        let source = "source_run_id" in value ? value.source_run_id : undefined;
        if (failed) {
          const result = await deps.pool.query<{ source: string }>(
            `select request.args->>'source_run_id' as source from job_request request join run on run.id=request.run_id
             where request.job='sync' and request.args->>'sync_name'=$1 and run.id=$2 and run.status='failed'`,
            [name, failed],
          );
          const retained =
            result.rows.length === 1 ? result.rows[0]?.source : undefined;
          if (!retained || (source && source !== retained)) throw missing();
          source = retained;
        }
        const named = source !== undefined;
        source ??= (await servedRun(deps.pool))?.run_id;
        if (!source)
          throw failure(
            "sync.snapshot_unavailable",
            "source_run_id",
            "Choose one published generation.",
            409,
          );
        try {
          const id = await enqueueManualSync(deps.pool, {
            dry_run: discard && value.dry_run,
            sync_name: name,
            definition_digest: deps.catalog.definition_digest,
            source_run_id: source,
            mode: discard
              ? "discard"
              : value.dry_run
                ? "preview"
                : failed
                  ? "resume"
                  : "run",
            selection: named ? "named" : "served",
            failed_run_id: failed ?? null,
            principal: context.principal,
            connection: context.principal.connection,
            address,
          });
          return syncRequest.parse({
            ...empty(entry),
            request_id: id,
            source_run_id: source,
            status: "queued",
          });
        } catch (error) {
          if (error instanceof SyncOperationError)
            throw failure(
              error.code,
              "request",
              "Inspect the sync before retrying an uncertain request.",
              503,
            );
          throw unavailable(error);
        }
      }),
  };
}
