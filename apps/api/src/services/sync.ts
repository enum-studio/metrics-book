import type pg from "pg";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { ProjectAccess } from "../access/project-access.js";
import { publishedRowPolicies } from "./row-scope.js";
import { resolveSyncPrincipal } from "../access/sync-principal.js";
import { credentialPrincipal } from "../auth/authenticate.js";
import type { Auth } from "../auth/auth.js";
import {
  decideSync,
  decideSyncCaller,
  pendingSync,
  syncCaller,
  syncSource,
  SyncOperationError,
  type SyncBinding,
  type SyncCaller,
  type SyncRequest,
} from "../db/sync-grants.js";
import { createLogger, type Logger } from "../log.js";
import type { DeadlinedPool } from "./deadlined-pool.js";
import type { DatasetCatalog } from "./query.js";
import { decideTags, maskingAudit } from "../access/policy-tags.js";
import { strictest, tagPolicy } from "./masking.js";
import {
  syncSelection,
  type SyncCatalog,
  type SyncEntry,
} from "./sync-project.js";
import type { SyncColumnMask, SyncTagRefusal } from "../db/sync-grants.js";
import {
  dbtColumnFlags,
  recordedLineageFlags,
  runColumnTags,
  type RunColumn,
} from "./lineage-flags.js";
import { LINEAGE_UNTAGGED, type LineageFlag } from "./lineage-untagged.js";

/** Spec section 3: 250 ms wake/select, 1,000 ms Cerbos, 500 ms commit, 250 ms margin. */
export const SYNC_SCAN_MS = 250;
const CERBOS_MS = 1000;
const COMMIT_MS = 500;
const MARGIN_MS = 250;
const RECONNECT_MS = 1000;
/** Audit principal for a request that names no deployed sync. */
const DISPATCHER = "sync_dispatcher";

export type SyncRefusal =
  | "sync.unavailable"
  | "sync.definition_changed"
  | "sync.snapshot_unavailable"
  | "sync.caller_unverified"
  | "sync.mapping_invalid"
  | "sync.classification_invalid"
  | "sync.field_denied"
  | "sync.key_masked"
  | "sync.unmask_refused"
  | "sync.deadline"
  | typeof LINEAGE_UNTAGGED
  | "unavailable";
export type SyncOutcome = {
  request_id: string;
  grant_id: string | null;
  code: SyncRefusal | null;
};
export type SyncServiceDeps = {
  /** One bounded api_rw connection: the only SQL worker. */
  pool: DeadlinedPool;
  /** A fresh, unconnected client for the one LISTEN session. */
  listener: () => pg.Client;
  authorizer: Authorizer;
  access: ProjectAccess;
  datasets: DatasetCatalog;
  catalog: SyncCatalog;
  deployment: SyncBinding;
  /** Rechecks the recorded credential and its current roles, or null. */
  revalidate: (caller: SyncCaller) => Promise<Principal | null>;
  logger?: Logger;
};

/** Production revalidation: the same check a download link's credential gets. */
export function revalidateCaller(auth: Auth) {
  return (caller: SyncCaller) =>
    credentialPrincipal(
      auth,
      { kind: caller.principal_kind, id: caller.principal_id, via: caller.via },
      caller.connection,
      caller.address,
    );
}

class Refused extends Error {
  constructor(
    readonly code: SyncRefusal,
    readonly principal: string,
    readonly masking?: { unmasked: string[]; masked: string[] },
    readonly refusal?: SyncTagRefusal,
  ) {
    super(code);
  }
}

/**
 * The policy tags a sync must ask Cerbos about, and the column masks it sends
 * whatever Cerbos says. Spec decision 5: a tag the sync declares under
 * `unmask` is decided for its account; any other tag is masked without asking.
 * A column whose masked tag is `deny`, or does not fit it, has no masked form,
 * so the sync is refused (mb check refuses it first). So is a primary key
 * column carrying a tag the sync does not unmask: the destination upserts on
 * the key, and a masked key merges the wrong rows. Tag policies come from the
 * root-owned sync catalog, never from catalog_node, which jobs writes.
 * `recorded` adds the tags the source run's lineage step recorded for each
 * column (syncRunColumns): they can only mask or refuse more, never less.
 */
export function syncTagPlan(
  entry: SyncEntry,
  recorded: ReadonlyMap<string, RunColumn> = new Map(),
):
  | {
      asked: string[];
      masked: string[];
      masks: (unmasked: ReadonlySet<string>) => Record<string, SyncColumnMask>;
    }
  | SyncTagRefusal {
  const unmask = new Set(entry.unmask);
  const byColumn = new Map<string, { tags: Set<string>; unfit: Set<string> }>();
  for (const field of entry.fields) {
    const column = byColumn.get(field.column) ?? {
      tags: new Set<string>(),
      unfit: new Set<string>(),
    };
    for (const tag of field.policy_tags) column.tags.add(tag);
    for (const tag of field.unfit) column.unfit.add(tag);
    byColumn.set(field.column, column);
  }
  for (const [name, { tags, unfit }] of recorded) {
    const column = byColumn.get(name) ?? {
      tags: new Set<string>(),
      unfit: new Set<string>(),
    };
    for (const tag of tags) column.tags.add(tag);
    for (const tag of unfit) column.unfit.add(tag);
    byColumn.set(name, column);
  }
  const policy = (tag: string) => {
    const declared = entry.policy_tags[tag];
    return tagPolicy(tag, null, {
      mask: declared?.mask,
      aggregates: "deny",
      round_step: declared?.round_step ?? undefined,
    });
  };
  for (const key of entry.primary_key)
    for (const tag of byColumn.get(key)?.tags ?? [])
      if (!unmask.has(tag))
        return {
          code: "sync.key_masked",
          field: `syncs.${entry.name}.primary_key.${key}`,
          value: tag,
        };
  const all = new Set<string>();
  for (const [column, { tags, unfit }] of byColumn)
    for (const tag of tags) {
      all.add(tag);
      if (!unmask.has(tag) && (unfit.has(tag) || policy(tag).mask === "deny"))
        return {
          code: "sync.field_denied",
          field: `syncs.${entry.name}.columns.${column}`,
          value: tag,
        };
    }
  return {
    asked: [...all].filter((tag) => unmask.has(tag)).sort(),
    masked: [...all].filter((tag) => !unmask.has(tag)).sort(),
    masks(unmasked) {
      const masks: Record<string, SyncColumnMask> = {};
      for (const [column, { tags }] of byColumn) {
        const hidden = [...tags].filter((tag) => !unmasked.has(tag));
        if (hidden.length === 0) continue;
        const chosen = strictest(hidden.map(policy));
        masks[column] =
          chosen.mask === "round" && chosen.roundStep !== undefined
            ? { mask: "round", round_step: Number(chosen.roundStep) }
            : { mask: chosen.mask };
      }
      return masks;
    },
  };
}

/** The dbt model a sync reads, by name. */
const syncModel = (entry: SyncEntry) => entry.model.split(".")[2] ?? "";

/** Every column of its model a sync reads, sorted. */
const syncColumns = (entry: SyncEntry) =>
  [
    ...new Set([
      ...entry.columns,
      ...entry.fields.map((field) => field.column),
      ...(entry.mappings ?? []).map((mapping) => mapping.source),
    ]),
  ].sort();

/**
 * The tags the lineage step of the sync's source run recorded for each
 * column the sync reads, before that run's publish
 * (policy_tag_lineage_column), or `unrecorded` when a column has no record
 * in a run that declares a tag, naming the first such column: its tags are
 * unknown, so it is never sent clear. Empty when the run declares no tag, or
 * has no lineage record at all, which lineageFlagged refuses in a project
 * that declares one.
 */
export async function syncRunColumns(
  pool: Pick<DeadlinedPool, "query">,
  entry: SyncEntry,
  sourceRun: string,
): Promise<Map<string, RunColumn> | { unrecorded: string }> {
  const run = await runColumnTags(pool, sourceRun);
  const found = new Map<string, RunColumn>();
  if (run === null || !run.declares) return found;
  const model = syncModel(entry);
  for (const column of syncColumns(entry)) {
    const recorded = run.columns.get(
      `dbt_column:${model}.${column}`.toLowerCase(),
    );
    if (recorded === undefined) return { unrecorded: column };
    found.set(column, recorded);
  }
  return found;
}

/**
 * The first column the sync reads that the lineage step of its source run
 * flags (lineage-untagged.ts, lineage-flags.ts), or null, or `unrecorded`
 * when that run has no lineage record in a project that declares a policy
 * tag. Read from policy_tag_lineage_flag, which jobs writes before the run's
 * publish: a flag there can only refuse a sync, never unmask one.
 */
export async function lineageFlagged(
  pool: Pick<DeadlinedPool, "query">,
  entry: SyncEntry,
  sourceRun: string,
): Promise<LineageFlag | null | "unrecorded"> {
  const model = syncModel(entry);
  const columns = syncColumns(entry);
  const flags = await recordedLineageFlags(pool, sourceRun);
  if (flags === null) return "unrecorded";
  const byColumn = dbtColumnFlags(flags);
  for (const column of columns) {
    const [flag] = byColumn.get(`${model}.${column}`.toLowerCase()) ?? [];
    if (flag) return flag;
  }
  return null;
}

/**
 * The API side of export authorization. It reads one admitted request at a
 * time, resolves everything from the deployed image and database facts, asks
 * Cerbos and commits audit and grant through sync_decide. Nothing runs on import.
 */
export function createSyncService(deps: SyncServiceDeps) {
  const logger = deps.logger ?? createLogger("error");
  const principals = [...deps.catalog.syncs.values()].map(
    (entry) => entry.principal,
  );
  if (deps.catalog.git_sha !== deps.deployment.git_sha)
    throw new Error(
      "sync.definition_changed: the sync catalog names another SHA",
    );
  if (deps.catalog.definition_digest !== deps.deployment.definition_digest)
    throw new Error(
      "sync.definition_changed: the sync catalog was made from other definitions",
    );
  if (new Set(principals).size !== principals.length)
    throw new Error("sync.unavailable: each sync needs its own account");
  const counts = { granted: 0, refused: 0, late: 0, failed: 0 };

  async function cerbos(
    principal: Principal,
    action: Parameters<Authorizer["authorize"]>[1],
    resources: AccessResource[],
    deadline: number,
  ): Promise<boolean> {
    const budget = Math.min(
      CERBOS_MS,
      deadline - COMMIT_MS - MARGIN_MS - Date.now(),
    );
    if (budget <= 0) throw new Refused("sync.deadline", principal.id);
    const decisions = await deps.authorizer.authorize(
      principal,
      action,
      resources,
      { signal: AbortSignal.timeout(budget) },
    );
    return decisions.every(Boolean);
  }

  async function authorize(request: SyncRequest): Promise<string | null> {
    const deadline = request.deadline.getTime();
    const entry = deps.catalog.syncs.get(request.sync_name);
    const principal =
      entry && resolveSyncPrincipal(deps.access, entry.principal);
    if (!entry || !principal) throw new Refused("sync.unavailable", DISPATCHER);
    const refuse = (code: SyncRefusal) => new Refused(code, entry.principal);
    if (request.definition_digest !== deps.deployment.definition_digest)
      throw refuse("sync.definition_changed");
    const selection = await syncSelection(entry, (dataset) =>
      deps.datasets.attributes(dataset),
    );
    if (typeof selection === "string") throw refuse(selection);
    // The tags the source run declared for each column, beside git's: a
    // column added or tagged by that run is masked before the catalog sync.
    const recorded = await syncRunColumns(
      deps.pool,
      entry,
      request.source_run_id,
    );
    // The refusal names the column with no record and the source run.
    if ("unrecorded" in recorded)
      throw new Refused(
        "sync.snapshot_unavailable",
        entry.principal,
        undefined,
        {
          code: "sync.snapshot_unavailable",
          field: `syncs.${entry.name}.columns.${recorded.unrecorded}`.slice(
            0,
            256,
          ),
          value: request.source_run_id,
        },
      );
    const tags = syncTagPlan(entry, recorded);
    if ("code" in tags)
      throw new Refused(tags.code, entry.principal, undefined, tags);
    // A column the lineage step of the source run flags is denied whatever
    // the sync unmasks: the project must declare its tag in git first. A
    // source run with no lineage record cannot say, so it is refused.
    const flagged = await lineageFlagged(
      deps.pool,
      entry,
      request.source_run_id,
    );
    // The recorded refusal names the source run (round 6 general L3).
    if (flagged === "unrecorded")
      throw new Refused(
        "sync.snapshot_unavailable",
        entry.principal,
        undefined,
        {
          code: "sync.snapshot_unavailable",
          field: "source_run_id",
          value: request.source_run_id,
        },
      );
    if (flagged)
      throw new Refused(LINEAGE_UNTAGGED, entry.principal, undefined, {
        code: LINEAGE_UNTAGGED,
        field:
          `syncs.${entry.name}.columns.${flagged.column.slice(flagged.column.indexOf(".") + 1)}`.slice(
            0,
            256,
          ),
        value: flagged.tag,
      });
    const policies = await publishedRowPolicies(
      deps.pool,
      deps.datasets,
      selection.datasets,
    );
    if ([...policies.values()].some((policy) => policy.protected))
      throw refuse("sync.mapping_invalid");
    const source = await syncSource(
      deps.pool,
      request.source_run_id,
      request.invocation_run_id,
    );
    if (
      source?.git_sha !== deps.deployment.git_sha ||
      !/^[0-9a-f]{64}$/.test(source.manifest_digest ?? "")
    )
      throw refuse("sync.snapshot_unavailable");
    const datasets: AccessResource[] = [];
    for (const dataset of selection.datasets) {
      const attr = await deps.datasets.attributes(dataset);
      if (attr === null) throw refuse("sync.mapping_invalid");
      datasets.push({ kind: "dataset", id: dataset, attr });
    }
    const sync: AccessResource = {
      kind: "sync",
      id: entry.name,
      attr: {
        operation: request.operation,
        trigger: entry.trigger,
        origin: entry.origin,
        fields: entry.columns,
        datasets: selection.datasets,
        restricted: selection.restricted_fields.length > 0,
        restricted_fields: selection.restricted_fields,
      },
    };
    if (source.trigger === "schedule") {
      // Scheduled work proves nothing about a caller, so it never previews or
      // discards: the recorded live publish and the deployed declaration decide.
      // sync_decide refuses a stale source too; only this checks the catalog trigger.
      if (request.operation === "preview" || request.operation === "discard")
        throw refuse("sync.caller_unverified");
      if (entry.trigger !== "after_publish" || source.live !== true)
        throw refuse("sync.snapshot_unavailable");
    } else if (source.trigger === "manual") {
      let caller: SyncCaller;
      try {
        caller = await syncCaller(deps.pool, request.id);
      } catch (error) {
        if (
          error instanceof SyncOperationError &&
          error.code === "sync.unavailable"
        )
          throw refuse("sync.caller_unverified");
        throw error;
      }
      // Served now, or a named passed publish even if rolled back; jobs checks retention.
      // sync_decide refuses a served caller's stale source too; this names the refusal first.
      if (
        caller.selection === "served" ? source.live !== true : !source.published
      )
        throw refuse("sync.snapshot_unavailable");
      let person: Principal | null = null;
      let allowed: boolean;
      try {
        person = await deps.revalidate(caller);
        // Run and resume need ops queue, a discard drops pending deliveries like
        // a rollback and needs ops discard; a preview needs the caller's own read.
        allowed =
          person !== null &&
          (await cerbos(
            person,
            caller.mode === "preview"
              ? { dataset: ["query"], sync: ["preview"] }
              : caller.mode === "discard"
                ? "discard"
                : "queue",
            caller.mode === "preview"
              ? [...datasets, sync]
              : [{ kind: "ops", id: caller.job_request_id, attr: {} }],
            deadline,
          ));
      } catch (error) {
        // An unanswered check is still the caller's attempt, so it is audited.
        await decideSyncCaller(deps.pool, {
          request_id: request.id,
          allowed: false,
          roles: person?.roles ?? [],
          refusal: error instanceof Refused ? error.code : "sync.unavailable",
        }).catch((auditError: unknown) => {
          counts.failed++;
          logger.warn("Sync caller refusal not recorded", {
            code:
              auditError instanceof SyncOperationError
                ? auditError.code
                : "failed",
          });
        });
        // The account's refusal names the account, never the caller.
        throw error instanceof Refused ? refuse(error.code) : error;
      }
      await decideSyncCaller(deps.pool, {
        request_id: request.id,
        allowed,
        roles: person?.roles ?? [],
        refusal: allowed
          ? null
          : person === null
            ? "sync.caller_unverified"
            : "forbidden",
      });
      if (!allowed)
        throw refuse(
          person === null ? "sync.caller_unverified" : "sync.unavailable",
        );
    } else throw refuse("sync.unavailable");
    // A preview also needs the account's own export eligibility.
    if (
      !(await cerbos(
        principal,
        { dataset: ["query"], sync: ["send"] },
        [...datasets, sync],
        deadline,
      ))
    )
      throw refuse("sync.unavailable");
    // Only the tags the sync declares under unmask are asked, for its account.
    const budget = Math.min(
      CERBOS_MS,
      deadline - COMMIT_MS - MARGIN_MS - Date.now(),
    );
    if (budget <= 0) throw refuse("sync.deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const decision = await Promise.race([
      decideTags(deps.authorizer, principal, tags.asked),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Refused("sync.deadline", entry.principal));
        }, budget);
      }),
    ]).finally(() => {
      clearTimeout(timer);
    });
    const masking = maskingAudit({
      unmasked: decision.unmasked,
      masked: new Set([...decision.masked, ...tags.masked]),
    });
    // A declared unmask passed review; failing to unmask it is an error, not a silent mask.
    if (decision.masked.size > 0)
      throw new Refused("sync.unmask_refused", entry.principal, masking, {
        code: "sync.unmask_refused",
        field: `syncs.${entry.name}.unmask`,
        value: [...decision.masked].sort().join(",").slice(0, 256),
      });
    return decideSync(deps.pool, {
      ...deps.deployment,
      request_id: request.id,
      allowed: true,
      principal: entry.principal,
      fields: entry.columns,
      origin: entry.origin,
      manifest_digest: source.manifest_digest ?? "",
      lease_seconds: entry.lease_seconds,
      quotas: entry.limits,
      masks: tags.masks(decision.unmasked),
      masking,
    });
  }

  /** Decide one admitted request. A refusal is audited when the database still accepts it. */
  async function decide(request: SyncRequest): Promise<SyncOutcome> {
    const outcome = (grant_id: string | null, code: SyncRefusal | null) => ({
      request_id: request.id,
      grant_id,
      code,
    });
    try {
      const grant = await authorize(request);
      counts.granted++;
      return outcome(grant, null);
    } catch (error) {
      const refused =
        error instanceof Refused
          ? error
          : new Refused(
              "unavailable",
              deps.catalog.syncs.get(request.sync_name)?.principal ??
                DISPATCHER,
            );
      if (!(error instanceof Refused))
        logger.error("Sync authorization failed", {
          code: error instanceof SyncOperationError ? error.code : "failed",
        });
      if (refused.code === "sync.deadline") counts.late++;
      else counts.refused++;
      try {
        await decideSync(deps.pool, {
          ...deps.deployment,
          request_id: request.id,
          allowed: false,
          principal: refused.principal,
          fields: ["refused"],
          origin: "https://refused.invalid",
          manifest_digest: "0".repeat(64),
          lease_seconds: 1,
          quotas: {},
          ...(refused.masking && { masking: refused.masking }),
          ...(refused.refusal && { refusal: refused.refusal }),
        });
      } catch (auditError) {
        // Missing evidence, a late request or a lost database leaves no grant either way.
        counts.failed++;
        logger.warn("Sync refusal not recorded", {
          code:
            auditError instanceof SyncOperationError
              ? auditError.code
              : "failed",
        });
      }
      return outcome(null, refused.code);
    }
  }

  let stopped = true;
  let running: Promise<void> | undefined;
  let again = false;
  let attempted: string | undefined;
  let listener: pg.Client | undefined;
  let scan: ReturnType<typeof setInterval> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;

  async function drain(): Promise<void> {
    const request = await pendingSync(deps.pool).catch((error: unknown) => {
      logger.warn("Sync scan failed", {
        code: error instanceof SyncOperationError ? error.code : "failed",
      });
      return null;
    });
    // One attempt per request: a refusal the database would not record expires.
    if (!request || request.id === attempted) return;
    attempted = request.id;
    await decide(request);
  }
  /** One worker; a wake while it runs sets one flag, never a queue. */
  function wake() {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = drain().finally(() => {
      running = undefined;
      if (again) {
        again = false;
        wake();
      }
    });
  }
  async function listen(): Promise<void> {
    const client = deps.listener();
    client.on("notification", wake);
    client.on("error", () => {
      if (listener !== client) return;
      listener = undefined;
      void client.end().catch(() => undefined);
      if (!stopped) reconnect ??= setTimeout(retry, RECONNECT_MS);
    });
    try {
      await client.connect();
      await client.query("listen sync_authorization");
    } catch (error) {
      void client.end().catch(() => undefined);
      throw error;
    }
    listener = client;
    wake();
  }
  function retry() {
    reconnect = undefined;
    if (stopped) return;
    listen().catch(() => {
      if (!stopped) reconnect ??= setTimeout(retry, RECONNECT_MS);
    });
  }

  return {
    decide,
    counts: () => ({ ...counts }),
    async start(): Promise<void> {
      if (!stopped) return;
      stopped = false;
      // The scan is authoritative; a lost NOTIFY costs at most one interval.
      scan = setInterval(wake, SYNC_SCAN_MS);
      try {
        await listen();
      } catch (error) {
        await this.stop();
        throw error;
      }
    },
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(scan);
      clearTimeout(reconnect);
      scan = reconnect = undefined;
      const client = listener;
      listener = undefined;
      await running;
      await client?.end();
    },
  };
}
