import type { Pool } from "pg";
import { z } from "zod";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import { type Principal, viaMbCli } from "../access/principal.js";
import type { AuditEvent, AuditLog } from "../audit/audit-log.js";
import { SECRETS_READ_SCOPE } from "../auth/client-ids.js";
import { type CatalogSecret, readSecretCatalog } from "../secrets/catalog.js";
import { ServiceError, unavailable } from "./service-error.js";

// What the Secrets page and the two Ops checks say of the stack's secrets
// (docs/specs/2026-12-15-secrets-screen.md, S4 to S8). mb build's list says
// which exist; the containers' reports only add state to it. A report can be
// forged by whatever holds jobs' database login, so nothing may act on one.

/** The two containers that report (S1). */
const REPORTERS = ["api", "jobs"];
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Rotation due within this many days, or past due, is shown as a warning and counted. */
const DUE_DAYS = 14;

const timestamp = z.iso.datetime().nullable();
const count = z.int().nonnegative();
export const secretSummary = z
  .object({
    total: count,
    /** Set in every container that uses it and reports. */
    set: count,
    /** Required, and a container says it has no value. */
    missing: count,
    /** The same for an optional one, which is not counted as missing. */
    not_set: count,
    /** No container that uses it has reported it. */
    not_reported: count,
    held_on_server: count,
    /** Rotation due in 14 days or less, or past due. */
    due: count,
  })
  .meta({ id: "SecretSummary" });
export const secretReporter = z
  .object({
    container: z.string(),
    /** Null before its first report. */
    reported_at: timestamp,
    /** Over 3 hours old: it may be stopped, or unable to reach its provider. */
    stale: z.boolean(),
    /** It runs another version than the api. */
    other_version: z.boolean(),
  })
  .meta({ id: "SecretReporter" });
const secretRow = z
  .object({
    name: z.string(),
    description: z.string(),
    how_to_get: z.string(),
    area: z.string(),
    origin: z.enum(["core", "project"]),
    used_by: z.array(z.string()),
    required: z.boolean(),
    rotate_days: z.int().positive(),
    state: z.enum([
      "set",
      "missing",
      "not_set",
      "not_reported",
      "held_on_server",
    ]),
    /** What each container that uses it said. */
    containers: z.array(
      z.object({
        container: z.string(),
        state: z.enum(["set", "missing", "not_reported"]),
        /** When a report first carried this value; null unless it is set. */
        since: timestamp,
        /** False when the first report already had it, so it may be older. */
        since_exact: z.boolean(),
        /** When it may have been replaced: the reports could not tell. */
        maybe_since: timestamp,
        rotate_by: timestamp,
        /** Due in 14 days or less, or past due. */
        due: z.boolean(),
      }),
    ),
  })
  .meta({ id: "Secret" });
export const secretList = z
  .object({
    /** Every secret counted, listed below or not. */
    summary: secretSummary,
    containers: z.array(secretReporter),
    secrets: z.array(secretRow),
    /** How many more there are, which this person may not see. */
    not_shown: count,
  })
  .meta({ id: "SecretList" });
export const secretHints = z
  .object({
    /**
     * The last four characters by name, one for each container that may show
     * them, in the order of the secret's containers. Empty where there is none.
     */
    hints: z.record(
      z.string(),
      z.array(z.object({ container: z.string(), hint: z.string() })),
    ),
  })
  .meta({ id: "SecretHints" });

type Row = z.infer<typeof secretRow>;
export type SecretCounts = {
  summary: z.infer<typeof secretSummary>;
  containers: z.infer<typeof secretReporter>[];
};

/** What `open` is asked of: the section itself, with nothing of any secret. */
export const SECRET_SECTION = {
  kind: "secret",
  id: "section",
  attr: {},
} satisfies AccessResource;

/** The position stands for the name, since Cerbos logs every id it decides on. */
const asResource = (secret: CatalogSecret): AccessResource => ({
  kind: "secret",
  id: `secret-${String(secret.position)}`,
  attr: {
    area: secret.area,
    origin: secret.origin,
    containers: secret.containers,
  },
});

/**
 * Why this caller gets no secret, whatever a policy says, or null for one who
 * may be decided on (S6). The audit row carries the reason.
 *
 * A person's own browser session passes. For the names, so does the person's
 * `mb` while it holds secrets:read, granted for an hour at most (S9). Hints
 * never leave the browser.
 */
export function secretsRefusal(
  principal: Principal,
  read: "names" | "hints",
): string | null {
  const { connection } = principal;
  if (principal.kind !== "person") return principal.kind;
  if (principal.impersonation !== undefined) return "impersonation";
  if (principal.page_export !== undefined) return "page_export";
  if (principal.via === "browser" && connection?.kind === "session")
    return null;
  if (read === "hints" || !viaMbCli(principal) || connection?.kind !== "oauth")
    return "session_required";
  if (principal.scopes?.includes(SECRETS_READ_SCOPE) !== true)
    return "scope_required";
  if (connection.expiresAt <= Date.now()) return "grant_expired";
  if (connection.expiresAt - connection.issuedAt > HOUR_MS)
    return "grant_too_long";
  return null;
}
/** The refusals a fresh `mb login --scopes secrets:read` settles. */
const NEEDS_GRANT = ["scope_required", "grant_expired", "grant_too_long"];

// Containers report every hour, so a report over 3 hours old has stopped. Here
// and in the hints read the database's clock decides, as it dated the report.
const REPORTS = `select c.container, r.commit, r.reported_at,
    coalesce(r.reported_at < now() - interval '3 hours', false) as stale, now() as now
  from unnest($1::text[]) c(container) left join secret_report r using (container)
  order by c.container`;
// The names read: it never selects the hint.
const ITEMS =
  "select container, name, state, since, since_exact, maybe_since from secret_report_item";
const HINTS = `select i.container, i.name, i.hint
  from secret_report_item i join secret_report r using (container)
  where i.hint is not null and i.name = any($1) and r.commit = $2
    and r.reported_at >= now() - interval '3 hours'`;

type Item = {
  container: string;
  name: string;
  state: "set" | "missing";
  since: Date | null;
  since_exact: boolean;
  maybe_since: Date | null;
};
const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;

/** One secret with what each container that uses it said (S2 and S4). */
export function secretState(
  secret: CatalogSecret,
  items: ReadonlyMap<string, Item>,
  now: Date,
): Row {
  const containers = secret.containers.map((container) => {
    const item = secret.held_by
      ? undefined
      : items.get(`${container} ${secret.name}`);
    const since = item?.state === "set" ? item.since : null;
    const rotateBy =
      since === null
        ? null
        : new Date(since.getTime() + secret.rotate_days * DAY_MS);
    return {
      container,
      state: item?.state ?? ("not_reported" as const),
      since: iso(since),
      since_exact: since !== null && item?.since_exact === true,
      maybe_since: since === null ? null : iso(item?.maybe_since),
      rotate_by: iso(rotateBy),
      due:
        rotateBy !== null &&
        rotateBy.getTime() - now.getTime() <= DUE_DAYS * DAY_MS,
    };
  });
  const said = (state: string) =>
    containers.some((each) => each.state === state);
  const state: Row["state"] = secret.held_by
    ? "held_on_server"
    : said("missing")
      ? secret.required
        ? "missing"
        : "not_set"
      : said("set")
        ? "set"
        : "not_reported";
  return {
    name: secret.name,
    description: secret.description,
    how_to_get: secret.how_to_get,
    area: secret.area,
    origin: secret.origin,
    used_by: secret.used_by,
    required: secret.required,
    rotate_days: secret.rotate_days,
    state,
    containers,
  };
}

export function createSecrets(deps: {
  pool: Pick<Pool, "query">;
  authorizer: Authorizer;
  audit: AuditLog;
  projectRoot: string;
  /** The api's own commit, which fixes every position. */
  gitSha: string;
  /** Where `mb login` goes, for a refusal's suggestion. */
  baseUrl: URL;
}) {
  const { pool, authorizer, audit, gitSha, baseUrl } = deps;
  let listed: CatalogSecret[] | null = null;
  try {
    listed = readSecretCatalog(deps.projectRoot);
  } catch {
    // Every read answers 503 then, and the reporter has logged it.
  }
  const catalog = () => {
    if (listed === null) throw unavailable();
    return listed;
  };

  /** A read the audit log cannot hold is not answered. */
  const record = (
    principal: Principal,
    requestId: string,
    event: Pick<AuditEvent, "action" | "decision"> & Partial<AuditEvent>,
  ) =>
    audit
      .record({
        principal,
        requestId,
        resource: { kind: SECRET_SECTION.kind, id: SECRET_SECTION.id },
        ...event,
      })
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
  const answered = (
    principal: Principal,
    requestId: string,
    action: string,
    secrets: readonly CatalogSecret[],
  ) =>
    secrets.length === 0
      ? Promise.resolve()
      : record(principal, requestId, {
          action,
          decision: "allow",
          status: "ok",
          secrets: {
            commit: gitSha,
            positions: secrets.map(({ position }) => position),
          },
        });

  async function open(
    principal: Principal,
    requestId: string,
    read: "names" | "hints",
  ) {
    const refused = (status: string, reason: string) =>
      record(principal, requestId, {
        action: "open_secrets",
        decision: "deny",
        status,
        reason,
      });
    const reason = secretsRefusal(principal, read);
    let allowed = false;
    if (reason === null)
      try {
        [allowed = false] = await authorizer.authorize(principal, "open", [
          SECRET_SECTION,
        ]);
      } catch (cause) {
        await refused("unavailable", "authorizer_unavailable");
        throw unavailable(cause);
      }
    if (!allowed) {
      await refused("forbidden", reason ?? "policy");
      if (reason !== null && NEEDS_GRANT.includes(reason))
        throw new ServiceError(
          403,
          "secrets.scope_required",
          "Reading the stack's secrets through mb requires secrets:read.",
          undefined,
          {
            field: "scope",
            value: principal.scopes?.join(" ") ?? "",
            rule: "secrets:read, granted to mb for at most one hour",
            suggestion: `mb login --scopes secrets:read --url ${baseUrl.origin}`,
          },
        );
      throw new ServiceError(
        403,
        "forbidden",
        "You cannot open Secrets. Ask an admin for access.",
        undefined,
        {
          field: "permission",
          value: "open",
          rule:
            read === "names"
              ? "secret/open, and a person's own browser session or mb with secrets:read"
              : "secret/open and a person's own browser session",
          suggestion: "Ask an admin for access to Secrets.",
        },
      );
    }
    await record(principal, requestId, {
      action: "open_secrets",
      decision: "allow",
      status: "ok",
    });
  }

  /** Those of `secrets` the person may do `action` to. */
  async function may(
    principal: Principal,
    action: "list" | "hint",
    secrets: CatalogSecret[],
  ) {
    const allowed = await authorizer
      .authorize(principal, action, secrets.map(asResource))
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    return secrets.filter((_secret, index) => allowed[index] === true);
  }

  /** Every secret with its state, the counts over them, and who reported when. */
  async function read(secrets: CatalogSecret[]) {
    const [reports, items] = await Promise.all([
      pool.query<{
        container: string;
        commit: string | null;
        reported_at: Date | null;
        stale: boolean;
        now: Date;
      }>(REPORTS, [REPORTERS]),
      pool.query<Item>(ITEMS),
    ]).catch((cause: unknown) => {
      throw unavailable(cause);
    });
    const now = reports.rows[0]?.now;
    if (now === undefined) throw unavailable();
    const byPlace = new Map(
      items.rows.map((item) => [`${item.container} ${item.name}`, item]),
    );
    const rows = new Map(
      secrets.map((secret) => [secret, secretState(secret, byPlace, now)]),
    );
    const all = [...rows.values()];
    const having = (state: Row["state"]) =>
      all.filter((row) => row.state === state).length;
    return {
      rows,
      summary: {
        total: all.length,
        set: having("set"),
        missing: having("missing"),
        not_set: having("not_set"),
        not_reported: having("not_reported"),
        held_on_server: having("held_on_server"),
        due: all.filter((row) => row.containers.some((each) => each.due))
          .length,
      },
      containers: reports.rows.map((report) => ({
        container: report.container,
        reported_at: iso(report.reported_at),
        stale: report.stale,
        other_version: report.commit !== null && report.commit !== gitSha,
      })),
    };
  }

  return {
    async list(
      principal: Principal,
      requestId: string,
    ): Promise<z.infer<typeof secretList>> {
      await open(principal, requestId, "names");
      const secrets = catalog();
      const shown = await may(principal, "list", secrets);
      const { rows, summary, containers } = await read(secrets);
      await answered(principal, requestId, "list_secrets", shown);
      return {
        summary,
        containers,
        secrets: shown.flatMap((secret) => rows.get(secret) ?? []),
        not_shown: secrets.length - shown.length,
      };
    },
    async hints(
      principal: Principal,
      requestId: string,
    ): Promise<z.infer<typeof secretHints>> {
      await open(principal, requestId, "hints");
      const shown = await may(
        principal,
        "hint",
        await may(principal, "list", catalog()),
      );
      // The catalog withdraws a hint at once, whatever a report still holds.
      const allowed = shown.filter((secret) => secret.hint_allowed);
      const { rows } = await pool
        .query<{ container: string; name: string; hint: string }>(HINTS, [
          allowed.map(({ name }) => name),
          gitSha,
        ])
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      // Each container's own hint, from the containers git gives the secret.
      const found = new Map(
        allowed.map((secret) => [
          secret,
          secret.containers.flatMap((container) =>
            rows
              .filter(
                (row) =>
                  row.name === secret.name && row.container === container,
              )
              .map(({ hint }) => ({ container, hint })),
          ),
        ]),
      );
      const hintsOf = (secret: CatalogSecret) => found.get(secret) ?? [];
      // The answer names every secret here, with a hint or without.
      await answered(principal, requestId, "list_secrets", shown);
      await answered(
        principal,
        requestId,
        "read_secret_hints",
        shown.filter((secret) => hintsOf(secret).length > 0),
      );
      return {
        hints: Object.fromEntries(
          shown.map((secret) => [secret.name, hintsOf(secret)]),
        ),
      };
    },
    /** The counts and report times alone, for the two Ops checks. The caller has been decided on as an Ops reader. */
    async counts(): Promise<SecretCounts> {
      const { summary, containers } = await read(catalog());
      return { summary, containers };
    },
  };
}
export type Secrets = ReturnType<typeof createSecrets>;
