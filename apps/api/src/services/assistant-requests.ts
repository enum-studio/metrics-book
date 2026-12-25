import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  CatalogRecordType,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { describeError } from "../auth/database-errors.js";
import type { Logger } from "../log.js";
import { errorName } from "./action-decision.js";
import {
  actionKeyDimension,
  inTheClear,
  namedIn,
  readRowNames,
  visibleActionRows,
} from "./action-row-scope.js";
import type { ShownName } from "./action-row-shown.js";
import type { ActionAnswer, ForRequest, PressFacts } from "./actions.js";
import type { ActionStatus } from "./actions-status.js";
import { openAddress } from "./app-work.js";
import { decideApps, ownBrowserSession } from "./apps.js";
import { alone, isAssistant } from "./assistant-alerts.js";
import { choicesOf } from "./assistant-choices.js";
import {
  type AskedBy,
  askerOf,
  askingDoor,
  asWritten,
  attached,
  changedSince,
  clientOf,
  decidedPart,
  dimensionOf,
  narrowedBy,
  recordWord,
  requestDigest,
  type RequestAnswered,
  type RequestList,
  type RequestOutcome,
  type RequestView,
  same,
  seen,
  type Seen,
  thingOf,
  writtenOf,
} from "./assistant-request-shapes.js";
import type { AssistantAccess, Refuser } from "./assistant-tools.js";
import { count, unrecorded } from "./counted.js";
import { constraintOf } from "./pins.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import {
  recordDatasets,
  recordReadDecisions,
  type RecordService,
} from "./records.js";
import { rowNarrowAllowed, splitBindings } from "./row-scope.js";
import { createTargetAccess, holdsTargets } from "./target-access.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";

/*
 * What a person's assistant asks for and the person answers
 * (docs/specs/2026-12-23-what-an-assistant-may-do.md, "Asking, and pressing"). A change
 * from any sign-in that counts as an assistant is never made: it is kept, whole, and a
 * link to our own page is the answer. There the person sees what a press would do now,
 * worked out as for a press of theirs, and approves or declines it from their own browser
 * session. An approval names the digest of all that was shown. It is a press like any
 * other: every question is asked again, it is held to the very values that were shown,
 * and the request is marked answered in the transaction that sends or saves, so it
 * counts once. For everybody else there is no such request.
 */

/** How long a person has to answer. */
const LASTS = "1 day";
/** How often what nobody answered is looked for, and how many at once. */
const SWEEP_MS = 60_000;
const SWEPT = 200;

type Row = {
  id: string;
  person_id: string;
  client_id: string;
  client_name: string | null;
  door: "assistant" | "cli" | "api";
  action: string;
  level: string | null;
  entity_key: string | null;
  body: unknown;
  shown: unknown;
  state: "waiting" | "approved" | "declined" | "expired" | "gone";
  created_at: Date;
  expires_at: Date;
  answered_at: Date | null;
  send_id: string | null;
};
/** Of a request, what says whom and what it may be named to. */
type Asked = Pick<
  Row,
  "id" | "client_id" | "door" | "action" | "entity_key" | "body" | "shown"
>;
/** What a query of one or more requests reads; semgrep refuses SQL built from a variable. */
const read = (db: Pick<Pool, "query">, person: string, id: string | null) =>
  db
    .query<Row>(
      `select r.id,r.person_id,r.client_id,o.name as client_name,r.door,r.action,r.level,r.entity_key,r.body,r.shown,
          case when r.state='waiting' and r.expires_at<=clock_timestamp() then 'expired' else r.state end as state,
          r.created_at,r.expires_at,
          case when r.state='waiting' and r.expires_at<=clock_timestamp() then r.expires_at else r.answered_at end as answered_at,
          r.send_id
        from public.assistant_request r left join public.oauth_client o on o.client_id=r.client_id
        where r.person_id=$1 and ($2::uuid is null and r.state='waiting' and r.expires_at>clock_timestamp() or r.id=$2)
        order by r.expires_at,r.id`,
      [person, id],
    )
    .then(({ rows }) => rows)
    .catch((cause: unknown) => {
      throw unavailable(cause);
    });

/** The press stops: what it would do is not what was shown, or it was answered. */
const changedUnder = () =>
  new ServiceError(
    409,
    "assistants.request_changed",
    "What this does is not what was shown, so nothing was sent.",
    undefined,
    {
      field: "digest",
      rule: "the digest of what the page shows now",
      suggestion: "Read the request again and show the person what it says.",
    },
  );
const answeredBefore = () =>
  new ServiceError(
    409,
    "assistants.request_answered",
    "This request does not wait for an answer any more, so nothing was sent.",
    undefined,
    {
      field: "id",
      rule: "a request that still waits",
      suggestion: "Read the request again to see how it stands.",
    },
  );

/** Nobody can judge a change to what they are not shown, so nobody is asked for one. */
const unreadable = () =>
  new ServiceError(
    403,
    "assistants.record_unreadable",
    "The person cannot read this record, so they cannot approve a change to it.",
    undefined,
    {
      field: "record_id",
      rule: "a record that the person who approves it may read",
      suggestion:
        "Ask an administrator for the right to read these records, or ask somebody who has it.",
    },
  );

/** How a press is confirmed and repeated is for the page, and is made anew there. */
const OF_THE_PRESS = new Set([
  "press_id",
  "confirm",
  "row_digest",
  "app_version",
]);
const keyOf = (body: Readonly<Record<string, unknown>>): string | null => {
  const key = body.entity_key ?? body.attach_metric;
  return typeof key === "string" ? key : null;
};
/** What it goes by when it is listed: also of a stored record, which the body only numbers. */
const listedAs = (body: Readonly<Record<string, unknown>>, now: Seen) =>
  keyOf(body) ?? now.record?.about?.key ?? now.record?.about?.metric ?? null;
/** The metrics it is about, each with what narrows it, as far as that is still kept. */
function metricsOf({ entity_key, body, shown }: Asked) {
  const given = z.record(z.string(), z.unknown()).safeParse(body).data ?? {};
  const items = z.array(attachedTo).safeParse(given.items);
  if (items.success) return items.data;
  const one = attachedTo.safeParse(given);
  if (one.success) return [one.data];
  const about = seen.safeParse(shown).data?.record?.about;
  if (about?.metric != null)
    return [{ attach_metric: about.metric, narrow: about.narrow }];
  // Over, so its values are gone, and the metric is all that is left of them.
  return entity_key === null
    ? []
    : [{ attach_metric: entity_key, narrow: undefined }];
}
const attachedTo = z.object({
  attach_metric: z.string(),
  narrow: z.record(z.string(), z.string()).optional(),
});
const fieldsOf = (body: Readonly<Record<string, unknown>>) =>
  z
    .record(z.string(), z.json())
    .catch({})
    .parse(body.fields ?? {});

export type AssistantRequestDeps = {
  pool: Pool;
  audit: AuditLog;
  logger: Logger;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  queries?: Pick<QueryService, "queryDataset" | "metricReading"> | undefined;
  pages: Pick<PageCatalog, "actions" | "connections" | "record_types">;
  apps: readonly ProjectApp[];
  access: Pick<AssistantAccess, "mayAsk" | "toolOf">;
  /** The one way an action runs. It asks here in turn, so it is handed over late. */
  press: (
    principal: Principal,
    requestId: string,
    name: string,
    raw: unknown,
    dryRun: boolean,
    asked: Date,
    bound: ForRequest,
  ) => Promise<ActionAnswer>;
  status: ActionStatus;
  /** A record's versions, as the person may read them. */
  history: RecordService["history"];
  /** What the digest of a request is keyed with (rowDigestKey). */
  digestKey: Buffer;
  /** Where the page of a request is. */
  baseUrl: URL;
  /** The most one person may have open (MB_ASSISTANT_REQUESTS). */
  most: number;
  /** Counts each reader's calls. */
  calls: Pick<RateLimiter, "take">;
};

export function createAssistantRequests(deps: AssistantRequestDeps) {
  const { pool, audit, logger, authorizer, catalog, pages, access } = deps;
  const actions = new Map(pages.actions.map((each) => [each.name, each]));
  const types = new Map(pages.record_types.map((type) => [type.name, type]));
  const targetAccess = createTargetAccess({
    pool,
    authorizer,
    ...(deps.queries && { queries: deps.queries }),
  });
  const typeOf = ({ target }: CatalogAction) =>
    "records" in target ? types.get(target.records) : undefined;
  const linkOf = (id: string) => new URL(`/requests/${id}`, deps.baseUrl).href;
  const plain = (label: string) =>
    label.trim().replace(/\s+/gu, " ").toLowerCase();
  const labelled = Map.groupBy(actions.values(), ({ label }) => plain(label));
  /**
   * What the action is called where a person answers for it: its label, and its name too
   * where another action reads the same, so that no two of them look alike here.
   */
  const calledIn = ({ name, label }: CatalogAction) =>
    (labelled.get(plain(label))?.length ?? 0) > 1
      ? `${label} (${name})`
      : label;

  type Verb =
    | "ask_person"
    | "read_request"
    | "approve_request"
    | "decline_request"
    | "expire_request";
  const told = (
    principal: Principal,
    requestId: string,
    verb: Verb,
    row:
      | (Pick<Row, "id" | "client_id" | "door" | "action"> & {
          level: string | null;
        })
      | null,
    decision: "allow" | "deny",
    status: string,
    more: { by?: Refuser | undefined; send?: string | undefined } = {},
  ) =>
    audit
      .record({
        principal,
        requestId,
        // Whoever views as somebody may only look, and the database takes no other word
        // from them. Whatever they tried here, they are told of nothing.
        ...(principal.impersonation === undefined
          ? { action: verb }
          : { action: "view", reason: verb }),
        resource: { kind: "assistant_request", id: row?.id ?? "(unknown)" },
        decision,
        status,
        ...(row !== null && {
          assistantRequest: {
            action: row.action,
            client: row.client_id,
            door: row.door,
            level: row.level,
            ...(more.by !== undefined && { refused_by: more.by }),
            ...(more.send !== undefined && { send: more.send }),
          },
        }),
      })
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });

  /** The assistant that asked, as every question about it is put today. */
  const assistantOf = (
    person: Pick<Principal, "id" | "roles" | "attributes">,
    { client_id, door }: Pick<Row, "client_id" | "door">,
  ): Principal => ({
    kind: "person",
    id: person.id,
    roles: [...person.roles],
    attributes: person.attributes,
    via: door === "assistant" ? "mcp" : "api",
    client_id,
    connection: {
      kind: "oauth",
      id: client_id,
      sessionId: null,
      issuedAt: 0,
      expiresAt: 0,
    },
  });

  /**
   * Which of the four says no now, or null: the person, the action's file, the company's
   * ceiling and what the person chose. All four are read anew. A connector alone is held
   * to a choice, since nothing else has one.
   */
  async function refuser(
    person: Pick<Principal, "id" | "roles" | "attributes">,
    asking: Pick<Row, "client_id" | "door">,
    action: CatalogAction | undefined,
  ): Promise<Refuser | null> {
    if (action === undefined || action.does === "read") return "file";
    if (person.roles.length === 0) return "person";
    const [no, choices] = await Promise.all([
      access.mayAsk(assistantOf(person, asking), action),
      asking.door === "assistant"
        ? choicesOf(pool, { personId: person.id, clientId: asking.client_id })
        : null,
    ]);
    if (no !== null) return no;
    return choices !== null &&
      !access
        .toolOf(action)
        .switches.every((name) => choices.get(name) === "ask")
      ? "choice"
      : null;
  }

  /** The record as it stands, as this person reads it: null where they may not. */
  async function stored(
    person: Principal,
    requestId: string,
    action: CatalogAction,
    type: string,
    id: string,
  ): Promise<Pick<NonNullable<Seen["record"]>, "held" | "about"> | null> {
    let records: Awaited<ReturnType<typeof deps.history>>["records"];
    try {
      ({ records } = await deps.history(person, type, id, requestId));
    } catch (cause) {
      if (cause instanceof ServiceError && [403, 404].includes(cause.status))
        return null;
      throw cause;
    }
    const newest = records.reduce<(typeof records)[number] | undefined>(
      (latest, each) =>
        latest === undefined || each.version > latest.version ? each : latest,
      undefined,
    );
    // A mask on a value that narrows it withholds what the record is about: two of them
    // may read the same.
    if (newest === undefined || (newest.masked_fields?.length ?? 0) > 0)
      return null;
    const about = attached.parse(newest);
    return {
      held: newest.fields,
      about: {
        ...about,
        name: await nameOf(person, requestId, action, type, about.key),
      },
    };
  }

  /** What the row of a stored record is called. Its key stands beside it either way. */
  async function nameOf(
    person: Principal,
    requestId: string,
    action: CatalogAction,
    type: string,
    key: string | null,
  ): Promise<ShownName | null> {
    const { entity, key: keyDimension } = types.get(type) ?? {};
    if (
      key === null ||
      entity === undefined ||
      keyDimension === undefined ||
      deps.queries === undefined ||
      action.entity_label === undefined
    )
      return null;
    try {
      const datasets = await recordDatasets(pool, { name: type, entity });
      const naming = namedIn(datasets, action.entity_label);
      if (naming === undefined) return null;
      const names = await readRowNames(
        pool,
        deps.queries,
        person,
        requestId,
        { dataset: naming.dataset, keyDimension },
        [key],
        naming.label,
      );
      return names.get(key) ?? null;
    } catch (cause) {
      logger.error("the row of a record was not named", {
        error: errorName(cause),
      });
      return null;
    }
  }

  /**
   * What the catalog calls the dimensions that narrow these. A word less hides nothing:
   * the dimension's own name stands in its place, and beside a word that another one
   * which may narrow such a record goes by too.
   */
  async function dimensionsOf(
    type: CatalogRecordType | undefined,
    narrowed: readonly {
      metric: string | null;
      narrow: Readonly<Record<string, string>>;
    }[],
  ): Promise<Seen["dimensions"]> {
    const by = narrowed.filter(({ narrow }) => Object.keys(narrow).length > 0);
    if (by.length === 0) return {};
    try {
      const field = new Map<string, string>();
      const others = new Set(
        type?.attach !== undefined && "narrow_by" in type.attach
          ? type.attach.narrow_by
          : [],
      );
      for (const metric of new Set(by.map((each) => each.metric))) {
        const bound = holdsTargets(type)
          ? await splitBindings(pool, metric)
          : new Map<string, Set<string>>();
        for (const each of [...bound.values()].flatMap((names) => [...names]))
          others.add(each);
        for (const each of by)
          if (each.metric === metric)
            for (const key of Object.keys(each.narrow)) {
              const [one, ...more] = bound.get(key) ?? [];
              field.set(
                dimensionOf(metric, key),
                one !== undefined && more.length === 0 ? one : key,
              );
            }
      }
      const { rows } = await pool.query<{ id: string; label: string | null }>(
        "select id,label from catalog_node where kind='dimension' and id=any($1::text[])",
        [
          [...new Set([...field.values(), ...others])].map(
            (each) => `dimension:${each}`,
          ),
        ],
      );
      const labels = new Map(rows.map(({ id, label }) => [id, label]));
      const shared = (label: string) =>
        rows.filter((each) => each.label === label).length > 1;
      return Object.fromEntries(
        [...field].flatMap(([at, each]) => {
          const label = labels.get(`dimension:${each}`);
          return label
            ? [[at, shared(label) ? `${label} (${each})` : label]]
            : [];
        }),
      );
    } catch (cause) {
      logger.error("the dimensions of a request were not named", {
        error: errorName(cause),
      });
      return {};
    }
  }

  /**
   * What a press of this would do now, worked out as a press of the person's own is and
   * then undone. It throws the refusal of such a press.
   */
  async function look(
    person: Principal,
    requestId: string,
    action: CatalogAction,
    body: unknown,
  ): Promise<{ now: Seen; facts: PressFacts }> {
    let facts: PressFacts | undefined;
    const sent = z.record(z.string(), z.unknown()).parse(body);
    const type = typeOf(action);
    let written: ReturnType<typeof writtenOf> | undefined;
    await deps.press(person, requestId, action.name, body, true, new Date(), {
      decided: (found) => {
        facts = found;
      },
      tried: (found) => {
        written = writtenOf(found, sent, holdsTargets(type));
      },
    });
    if (facts === undefined) throw unavailable();
    let record: Seen["record"] = null;
    const { target } = action;
    if (written?.record != null) {
      const { id, version } = written.record;
      const named = z.object({ record_id: z.string() }).safeParse(sent).data;
      const before = named?.record_id ?? (version > 1 ? id : undefined);
      if (before === undefined)
        // A new record has an id of its own at every try, so none is named.
        record = { id: null, version, held: {}, about: null };
      else {
        const held =
          "records" in target
            ? await stored(person, requestId, action, target.records, before)
            : null;
        if (held === null) throw unreadable();
        record = { id, version, ...held };
      }
    }
    const periods = written?.periods ?? [];
    return {
      now: {
        ...decidedPart(facts),
        record,
        periods,
        dimensions: await dimensionsOf(type, [
          ...periods,
          ...(record?.about ? [record.about] : []),
        ]),
      },
      facts,
    };
  }

  type Named = { theirs: boolean; key: string | null };
  /**
   * Whether what each of these is about is this person's to see now, and the key to name
   * it by. Where nobody can say, it is not. A request on no row of ours is theirs, and one
   * on a metric is without a key, since its page names the metric. Everything is asked
   * once for all of them: once for each entity, and once for each metric.
   */
  async function rowsOf(
    person: Principal,
    asked: readonly Asked[],
  ): Promise<Map<string, Named>> {
    const found = new Map<string, Named>();
    const byEntity = new Map<string, { row: Asked; action: CatalogAction }[]>();
    const onMetrics: { row: Asked; type: CatalogRecordType }[] = [];
    for (const row of asked) {
      const action = actions.get(row.action);
      if (action === undefined) {
        found.set(row.id, { theirs: false, key: null });
        continue;
      }
      const { target } = action;
      const type = "records" in target ? types.get(target.records) : undefined;
      // No row of ours stands behind it: who may run it may read its key.
      const entity = action.entity ?? type?.entity;
      if (type?.attach !== undefined) onMetrics.push({ row, type });
      else if (row.entity_key === null || entity === undefined)
        found.set(row.id, { theirs: true, key: row.entity_key });
      else {
        const group = JSON.stringify([entity, type?.name ?? null]);
        byEntity.set(group, [...(byEntity.get(group) ?? []), { row, action }]);
      }
    }
    /** What cannot be answered is a no for all that it was asked for. */
    const orNone = async (
      rows: readonly Asked[],
      work: () => Promise<(row: Asked) => Named>,
    ) => {
      let of: (row: Asked) => Named = () => ({ theirs: false, key: null });
      try {
        of = await work();
      } catch (cause) {
        logger.error("the row of an assistant's request could not be checked", {
          error: errorName(cause),
        });
      }
      for (const row of rows) found.set(row.id, of(row));
    };
    await Promise.all([
      ...[...byEntity.values()].map((group) =>
        orNone(
          group.map(({ row }) => row),
          () => onRows(person, group),
        ),
      ),
      ...(onMetrics.length === 0
        ? []
        : [
            orNone(
              onMetrics.map(({ row }) => row),
              () => onMetric(person, onMetrics),
            ),
          ]),
    ]);
    // Somebody may have hidden the record since, and then no press changes it.
    const changing = asked.flatMap((row) => {
      const id = recordOf(row);
      return id === undefined ? [] : [[row.id, id.toLowerCase()] as const];
    });
    if (changing.length > 0) {
      const live = await pool
        .query<{ id: string }>(
          `select r.id from public.record r cross join lateral (select hidden from public.record_version where record_id=r.id order by version desc limit 1) v
            where r.id::text=any($1::text[]) and not v.hidden`,
          [[...new Set(changing.map(([, id]) => id))]],
        )
        .then(({ rows }) => new Set(rows.map(({ id }) => id)))
        .catch((cause: unknown) => {
          logger.error("the record of a request could not be checked", {
            error: errorName(cause),
          });
          return new Set<string>();
        });
      for (const [row, id] of changing)
        if (!live.has(id)) found.set(row, { theirs: false, key: null });
    }
    return found;
  }

  /** Those of one entity: whether each row is this person's, and its key in the clear. */
  async function onRows(
    person: Principal,
    group: readonly { row: Asked; action: CatalogAction }[],
  ): Promise<(row: Asked) => Named> {
    const none = () => ({ theirs: false, key: null });
    const [first] = group;
    if (first === undefined) return none;
    const { action } = first;
    const { target } = action;
    const type = "records" in target ? types.get(target.records) : undefined;
    const entity = action.entity ?? type?.entity;
    if (entity === undefined) return none;
    const datasets = await recordDatasets(pool, { name: action.name, entity });
    const dimension =
      type === undefined
        ? await actionKeyDimension(pool, entity)
        : (type.key ?? null);
    const keysOf = (some: typeof group) => [
      ...new Set(
        some.flatMap(({ row: { entity_key } }) =>
          entity_key === null ? [] : [entity_key],
        ),
      ),
    ];
    // A press of these reads the row, and stops where it is gone.
    const needed = keysOf(group.filter(({ action }) => readsRow(action)));
    const [dataset] = datasets;
    const [rows, clear, reads, there] = await Promise.all([
      visibleActionRows(
        pool,
        catalog,
        deps.queries,
        person,
        datasets,
        dimension,
        keysOf(group),
      ),
      inTheClear(pool, authorizer, person, [
        ...new Set([entity, dimension ?? entity]),
      ]),
      type !== undefined && group.some(({ row }) => changesRecord(row))
        ? recordReadDecisions(pool, authorizer, catalog, person, [
            { type, datasets },
          ]).then(({ allowed }) => allowed[0] === true)
        : true,
      needed.length > 0 &&
      deps.queries !== undefined &&
      dataset !== undefined &&
      dimension !== null
        ? readRowNames(
            pool,
            deps.queries,
            person,
            randomUUID(),
            { dataset, keyDimension: dimension },
            needed,
            dimension,
          )
        : new Map<string, ShownName>(),
    ]);
    const isNeeded = new Set(needed);
    return (row) => {
      const { entity_key: key } = row;
      const theirs =
        clear &&
        key !== null &&
        rows.has(key) &&
        (!isNeeded.has(key) || there.has(key)) &&
        (reads || !changesRecord(row));
      return { theirs, key: theirs ? key : null };
    };
  }

  /** Those on metrics: the datasets, the row rules, and the value for one that is a target. */
  async function onMetric(
    person: Principal,
    asked: readonly { row: Asked; type: CatalogRecordType }[],
  ): Promise<(row: Asked) => Named> {
    const about = new Map(
      asked.map(({ row, type }) => [row.id, { type, on: metricsOf(row) }]),
    );
    const metrics = [
      ...new Set(
        [...about.values()].flatMap(({ on }) =>
          on.map(({ attach_metric }) => attach_metric),
        ),
      ),
    ];
    const targets = new Set(
      [...about.values()].flatMap(({ type, on }) =>
        holdsTargets(type) ? on.map(({ attach_metric }) => attach_metric) : [],
      ),
    );
    const [datasets, valued] = await Promise.all([
      Promise.all(
        metrics.map(
          async (metric) =>
            [
              metric,
              await recordDatasets(
                pool,
                // Any type on a metric: its datasets are the metric's own.
                asked[0]?.type,
                { metric },
              ),
            ] as const,
        ),
      ).then((each) => new Map(each)),
      Promise.all(
        [...targets].map(
          async (metric) =>
            [
              metric,
              (await targetAccess(person, metric)).refusal === null,
            ] as const,
        ),
      ).then((each) => new Map(each)),
    ]);
    const { decisions } = await recordReadDecisions(
      pool,
      authorizer,
      catalog,
      person,
      [...new Set(asked.map(({ type }) => type))].map((type) => ({
        type,
        datasets: [...new Set([...datasets.values()].flat())],
      })),
    );
    const allowed = new Set(
      decisions
        .filter((each) => each.allowed)
        .map(({ resource: { kind, id } }) => `${kind}:${id}`),
    );
    return (row) => {
      const { type, on } = about.get(row.id) ?? {};
      const action = actions.get(row.action);
      const explains =
        action !== undefined &&
        "records" in action.target &&
        action.target.explanation !== undefined;
      const theirs =
        type !== undefined &&
        on !== undefined &&
        (!changesRecord(row) || allowed.has(`record_type:${type.name}`)) &&
        on.every(({ attach_metric, narrow }) => {
          const held = datasets.get(attach_metric) ?? [];
          return (
            held.length > 0 &&
            held.every((name) => allowed.has(`dataset:${name}`)) &&
            valued.get(attach_metric) !== false &&
            // Over, nothing says what narrowed it, and nothing of it is told.
            (narrow === undefined ||
              rowNarrowAllowed(catalog, person, held, explains ? {} : narrow))
          );
        });
      return { theirs, key: null };
    };
  }

  const readsRow = ({ decide_on, from_row }: CatalogAction) =>
    (decide_on?.row?.length ?? 0) > 0 || from_row !== undefined;
  /** It changes a record that is there, which its person then has to be able to read. */
  const recordOf = ({ body }: Asked) =>
    z.object({ record_id: z.string() }).safeParse(body).data?.record_id;
  const changesRecord = (row: Asked) => recordOf(row) !== undefined;

  /**
   * How these stand with their person now, for a list: which of the four says no, whether
   * they may be told of it, and its key. The same question is put once.
   */
  async function standings(
    person: Principal,
    rows: readonly Asked[],
  ): Promise<Map<string, Named & { by: Refuser | null }>> {
    const said = new Map<string, Promise<Refuser | null>>();
    const by = (row: Asked) => {
      const question = JSON.stringify([row.action, row.client_id, row.door]);
      const answer =
        said.get(question) ?? refuser(person, row, actions.get(row.action));
      said.set(question, answer);
      return answer;
    };
    const [refusers, named] = await Promise.all([
      Promise.all(rows.map(by)),
      rowsOf(person, rows),
    ]);
    return new Map(
      rows.map(({ id }, at) => [
        id,
        {
          ...(named.get(id) ?? { theirs: false, key: null }),
          by: refusers[at] ?? null,
        },
      ]),
    );
  }
  const rowOf = async (person: Principal, row: Row): Promise<Named> =>
    (await rowsOf(person, [row])).get(row.id) ?? { theirs: false, key: null };

  /** Its place in the app it goes to, for a person who may open that. */
  async function openOf(
    person: Principal,
    action: CatalogAction,
    key: string | null,
  ): Promise<RequestView["open"]> {
    const { target, entity } = action;
    if (!("app" in target) || key === null) return null;
    const app = deps.apps.find(({ name }) => name === target.app);
    if (app === undefined) return null;
    const entries = Object.entries(app.opens ?? {});
    const [name, entry] =
      entries.find(([each]) => each === target.object) ??
      entries.find(
        ([, each]) => entity !== undefined && each.entity === entity,
      ) ??
      [];
    if (name === undefined || entry === undefined) return null;
    const [opened] = await decideApps(authorizer, person, [app]);
    const link = opened?.held.includes(entry.permission)
      ? openAddress(app, name, key)
      : null;
    return link === null ? null : { label: `Open in ${app.label}`, link };
  }

  const goesTo = (action: CatalogAction): string[] =>
    "records" in action.target ? [] : [access.toolOf(action).about];
  const identity = (row: Row) => ({
    id: row.id,
    asked_by: askerOf(row.client_id, row.client_name),
    asked_at: row.created_at.toISOString(),
    expires_at: row.expires_at.toISOString(),
    answered_at: row.answered_at?.toISOString() ?? null,
  });
  /** What stands of a request the person may be told nothing of. */
  const withheld = (row: Row): RequestView => ({
    ...identity(row),
    state: "not_allowed",
    label: null,
    key: null,
    open: null,
  });

  /**
   * Everything the digest names: who asked for what, all that a press is held to, and
   * the page as it is read, so that nothing on it is left out.
   */
  const digestOf = (
    row: Row,
    asker: AskedBy,
    now: Seen,
    page: Pick<RequestView, "label" | "key" | "open"> & {
      shown: Omit<NonNullable<RequestView["shown"]>, "digest">;
    },
  ) =>
    requestDigest(deps.digestKey, {
      id: row.id,
      person: row.person_id,
      client: row.client_id,
      asker,
      door: row.door,
      action: row.action,
      body: row.body,
      now,
      page,
    });

  function shownOf(
    row: Row,
    action: CatalogAction,
    now: Seen,
  ): Omit<NonNullable<RequestView["shown"]>, "digest"> {
    const asked = seen.parse(row.shown);
    const body = z.record(z.string(), z.unknown()).parse(row.body);
    const typed = fieldsOf(body);
    const declared = new Map(action.fields.map((each) => [each.name, each]));
    const isText = (name: string) => declared.get(name)?.type === "text";
    const { target } = action;
    const type = typeOf(action);
    const explains = "records" in target && target.explanation !== undefined;
    // A column by the name of a field is what stands there now. A record of ours says
    // itself what it holds, and a column beside it is of the row it is on.
    const byField = new Map(
      ("records" in target ? [] : now.columns).flatMap((each) => {
        const name = each.name.slice(each.name.indexOf(".") + 1);
        return Object.hasOwn(typed, name) && !isText(name)
          ? [[name, each] as const]
          : [];
      }),
    );
    const beside = new Set([...byField.values()].map(({ name }) => name));
    const held = now.record?.held ?? {};
    const about = now.record?.about ?? null;
    // An explanation is a note of its own: the record it closes keeps what it holds.
    const over: Readonly<Record<string, unknown>> = explains ? {} : held;
    const empty = (value: unknown) =>
      value === undefined || value === null || value === "";
    // A new version holds what is sent and no more. A target alone keeps the rest.
    const emptied =
      explains || "hide" in body || holdsTargets(type) || about === null
        ? []
        : Object.keys(held).filter(
            (name) => !Object.hasOwn(typed, name) && !empty(held[name]),
          );
    const described = (name: string) => {
      const field =
        declared.get(name) ?? type?.fields.find((each) => each.name === name);
      const unit = declared.get(name)?.unit;
      return {
        name,
        type: field?.type ?? "text",
        ...(field?.options && { options: field.options }),
        unit: now.units[name] ?? (typeof unit === "string" ? unit : null),
      };
    };
    const textOf = (name: string) =>
      typeof over[name] === "string" && over[name] !== ""
        ? { from: over[name] }
        : {};
    const changes: Record<string, unknown> = {
      ...typed,
      ...Object.fromEntries(emptied.map((name) => [name, null])),
      ...(explains && !Object.hasOwn(typed, "status") && { status: "done" }),
    };
    /** A text of its own part of the page, and not a line of a table. */
    const asText = (name: string, value: unknown) =>
      described(name).type === "text" &&
      (typeof value === "string" || typeof over[name] === "string");
    const replaced =
      holdsTargets(type) &&
      now.periods.length === 1 &&
      typeof held.value === "string"
        ? held.value
        : null;
    const word = thingOf(action);
    const columns = now.columns
      .filter(({ name }) => !beside.has(name))
      .map((each) => {
        const was = asked.columns.find(({ name }) => name === each.name);
        return {
          ...each,
          leaves: now.leaving.includes(each.name),
          ...(was !== undefined &&
            was.value !== each.value && { was: was.value }),
        };
      });
    return {
      fields: Object.entries(changes)
        .filter(([name, value]) => !asText(name, value))
        .map(([name, value]) => {
          const from =
            byField.get(name)?.value ??
            (explains && name === "status" ? held[name] : over[name]);
          return {
            ...described(name),
            value: z.json().parse(value),
            ...(from !== undefined && { from: z.json().parse(from) }),
          };
        }),
      texts: Object.entries(changes).flatMap(([name, value]) =>
        asText(name, value) &&
        // One that is sent empty goes too, so it is said.
        (Object.hasOwn(typed, name) || !(empty(value) && empty(over[name])))
          ? [
              {
                name,
                text: typeof value === "string" ? value : "",
                ...textOf(name),
              },
            ]
          : [],
      ),
      deletes: "hide" in body ? "hide" : now.deletes ? "delete" : null,
      goes_to: goesTo(action),
      periods: now.periods.map((each) => ({
        ...each,
        // A single write does not tell what it took the place of. The record does.
        old: each.old ?? replaced,
        narrow: narrowedBy(each.metric, each.narrow, now),
      })),
      metric:
        typeof body.attach_metric === "string" ? body.attach_metric : null,
      record:
        about === null
          ? null
          : {
              word: recordWord(action) ?? "record",
              key: about.key,
              name: about.name,
              metric: about.metric,
              from: about.from,
              to: about.to,
              grain: about.attach_grain,
              narrow: narrowedBy(about.metric, about.narrow, now),
              fields: Object.entries(held)
                .filter(
                  ([name, value]) =>
                    !empty(value) &&
                    !(Object.hasOwn(changes, name) && !explains) &&
                    !(explains && name === "status"),
                )
                .map(([name, value]) => ({ ...described(name), value })),
            },
      thing:
        word === null || (columns.length === 0 && now.name === null)
          ? null
          : { word, name: now.name, columns },
      changed: changedSince(asked, now),
      action_changed:
        asked.definition !== now.definition || asked.deletes !== now.deletes,
    };
  }

  /** How far what was approved came, for the person. Null where nobody can say now. */
  async function sentOf(
    person: Principal,
    requestId: string,
    row: Row,
    action: CatalogAction,
  ): Promise<RequestView["sent"]> {
    const common = { done: action.done ?? null, goes_to: goesTo(action) };
    // A record was saved in the transaction that marked the request.
    if (row.send_id === null)
      return { id: null, status: "done", advice: null, ...common };
    try {
      const { status, advice } = await deps.status(
        person,
        requestId,
        row.send_id,
      );
      return { id: row.send_id, status, advice, ...common };
    } catch (cause) {
      if (cause instanceof ServiceError && cause.status < 500) return undefined;
      throw cause;
    }
  }

  type Looked = {
    view: RequestView;
    /** What a press has to find again. Only where it may be approved. */
    now?: { action: CatalogAction; seen: Seen; facts: PressFacts };
    by?: Refuser;
  };
  /** The request as its person sees it now. */
  async function viewOf(
    person: Principal,
    requestId: string,
    row: Row,
  ): Promise<Looked> {
    const action = actions.get(row.action);
    const by = await refuser(person, row, action);
    const asking: Principal = { ...person, asked_via: row.door };
    if (row.state !== "waiting") {
      // What is over is named to somebody who may still do it, whoever else says no.
      const { theirs, key } =
        action === undefined || by === "person"
          ? { theirs: false, key: null }
          : await rowOf(person, row);
      if (action === undefined || !theirs)
        return { view: { ...withheld(row), state: row.state } };
      return {
        view: {
          ...identity(row),
          state: row.state,
          label: calledIn(action),
          key,
          open: await openOf(person, action, key),
          ...(row.state === "approved" && {
            sent: await sentOf(person, requestId, row, action),
          }),
        },
      };
    }
    if (by !== null || action === undefined)
      return { view: withheld(row), by: by ?? "file" };
    // The page, the list and the bell name the same ones. On a metric the press below asks
    // all that the list does, so it is asked here only where the press says no.
    const { target } = action;
    const onMetric =
      "records" in target && types.get(target.records)?.attach !== undefined;
    const { theirs, key } = onMetric
      ? { theirs: true, key: null }
      : await rowOf(person, row);
    if (!theirs) return { view: withheld(row), by: "person" };
    const base = {
      ...identity(row),
      state: "waiting" as const,
      label: calledIn(action),
      key,
    };
    let found: Awaited<ReturnType<typeof look>>;
    try {
      found = await look(asking, requestId, action, row.body);
    } catch (cause) {
      if (!(cause instanceof ServiceError)) throw cause;
      // As a press answers it: a row or a right that is not theirs is not there.
      if (cause.status === 404 || cause.code === "assistants.record_unreadable")
        return { view: withheld(row), by: "person" };
      if (cause.status >= 500 || cause.status === 429) throw cause;
      if (onMetric && !(await rowOf(person, row)).theirs)
        return { view: withheld(row), by: "person" };
      return {
        view: {
          ...base,
          blocked: { code: cause.code, message: cause.message },
          open: null,
        },
      };
    }
    const open = await openOf(person, action, row.entity_key);
    const shown = shownOf(row, action, found.now);
    return {
      view: {
        ...base,
        shown: {
          digest: digestOf(row, base.asked_by, found.now, {
            label: base.label,
            key,
            open,
            shown,
          }),
          ...shown,
        },
        open,
      },
      now: { action, seen: found.now, facts: found.facts },
    };
  }

  const missing = () => notFound("request_not_found");
  const reading = async (
    principal: Principal,
    requestId: string,
    verb: Verb,
  ) => {
    try {
      await count(
        deps.calls,
        principal,
        `assistant_request:${principal.id}:${ownBrowserSession(principal) ? "" : (clientOf(principal) ?? "")}`,
        "Too many calls about requests this minute.",
      );
    } catch (cause) {
      if (!(cause instanceof ServiceError) || !unrecorded.has(cause))
        await told(principal, requestId, verb, null, "deny", "rate_limited");
      throw cause;
    }
  };

  /**
   * The person's own request, for their own browser session. To anybody else, and to an
   * administrator who views as them, it is as one that is not there.
   */
  async function own(
    principal: Principal,
    requestId: string,
    id: string,
    verb: Verb,
  ): Promise<Row> {
    await reading(principal, requestId, verb);
    const [row] =
      ownBrowserSession(principal) && z.uuid().safeParse(id).success
        ? await read(pool, principal.id, id)
        : [];
    if (row !== undefined) return row;
    await told(principal, requestId, verb, null, "deny", "request_not_found");
    throw missing();
  }
  const again = async (principal: Principal, id: string): Promise<Row> => {
    const [row] = await read(pool, principal.id, id);
    if (row === undefined) throw missing();
    return row;
  };

  /** Marks it answered. Any word but `answered` is how it stands instead. */
  const answer = async (
    db: Pick<PoolClient, "query">,
    row: Row,
    /** What an approval needs switched on for the assistant. Without it, a decline. */
    approved: { switches: readonly string[] } | null,
    became: { send?: string; record?: string } = {},
  ) => {
    const { rows } = await db
      .query<{ outcome: string }>(
        "select public.assistant_request_answer($1,$2,$3,$4,$5,$6) as outcome",
        [
          row.id,
          row.person_id,
          approved !== null,
          became.send ?? null,
          became.record ?? null,
          approved?.switches ?? null,
        ],
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    return rows[0]?.outcome;
  };

  /** Keeps what an assistant sent, and answers with the page where its person says. */
  async function ask(
    principal: Principal,
    requestId: string,
    action: CatalogAction,
    raw: unknown,
    asked: Date,
  ): Promise<ActionAnswer> {
    const client = clientOf(principal);
    const door = askingDoor(principal);
    const refused = async (
      error: ServiceError,
      by?: Refuser,
    ): Promise<ServiceError> => {
      await told(
        principal,
        requestId,
        "ask_person",
        {
          id: "(none)",
          client_id: client ?? "",
          door,
          action: action.name,
          level: action.assistants ?? null,
        },
        "deny",
        error.code,
        { by },
      );
      return error;
    };
    if (client === null) throw await refused(notFound("action_not_found"));
    const by = await refuser(principal, { client_id: client, door }, action);
    if (by !== null) throw await refused(notFound("action_not_found"), by);
    let facts: PressFacts | undefined;
    // As the assistant first: every question of a press, each asked twice.
    try {
      await deps.press(
        principal,
        requestId,
        action.name,
        asWritten(action, raw),
        true,
        asked,
        {
          decided: (found) => {
            facts = found;
          },
        },
      );
    } catch (cause) {
      if (cause instanceof ServiceError) throw await refused(cause);
      throw cause;
    }
    if (facts === undefined) throw unavailable();
    const press = facts.body.press_id;
    const body = Object.fromEntries(
      Object.entries(facts.body).filter(([name]) => !OF_THE_PRESS.has(name)),
    );
    // Then as the person alone: what they would have been shown now, for the page to say
    // what changed since. None of it goes back to the assistant.
    const person: Principal = {
      ...alone(principal),
      asked_via: door,
      ...(principal.connection && { rests_on: principal.connection }),
    };
    let now: Seen;
    try {
      ({ now } = await look(person, requestId, action, body));
    } catch (cause) {
      if (cause instanceof ServiceError) throw await refused(cause, "person");
      throw cause;
    }
    // What ran out makes room, and is written down as that.
    await sweep(principal.id).catch((cause: unknown) => {
      throw unavailable(cause);
    });
    const { rows } = await pool
      .query<{
        id: string;
        state: Row["state"];
        expires_at: Date;
        repeated: boolean;
      }>(
        "select * from public.assistant_request_ask($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        [
          principal.id,
          client,
          door,
          action.name,
          action.assistants === "ask" ? "ask" : null,
          listedAs(body, now),
          JSON.stringify(body),
          JSON.stringify(now),
          typeof press === "string" ? press : null,
          requestId,
          LASTS,
          deps.most,
        ],
      )
      .catch(async (cause: unknown) => {
        const broken = constraintOf(cause);
        if (broken === "assistant_request_open_limit")
          throw await refused(
            new ServiceError(
              429,
              "assistants.requests_open",
              `${String(deps.most)} requests wait for this person's answer, the most that may wait.`,
              undefined,
              {
                field: "request",
                value: deps.most,
                rule: "what assistants ask of one person stays within MB_ASSISTANT_REQUESTS",
                suggestion:
                  "Tell the person to answer what waits under Alerts, then ask again.",
              },
            ),
          );
        if (broken === "assistant_request_press_used")
          throw await refused(
            new ServiceError(
              409,
              "actions.press_reused",
              "This press_id was used with other values.",
              undefined,
              {
                field: "press_id",
                rule: "one press_id for one press",
                suggestion: "Send a new press_id for another change.",
              },
            ),
          );
        if (broken === "assistant_request_size_check")
          throw await refused(
            new ServiceError(
              400,
              "invalid_body",
              "This change is too large to be asked for.",
              undefined,
              {
                field: "body",
                rule: "at most 256 KiB",
                suggestion: "Ask for it in smaller parts.",
              },
            ),
          );
        throw unavailable(cause);
      });
    const [kept] = rows;
    if (kept === undefined) throw unavailable();
    // Written down before the assistant is told, so no link goes out unrecorded.
    await told(
      principal,
      requestId,
      "ask_person",
      {
        id: kept.id,
        client_id: client,
        door,
        action: action.name,
        level: action.assistants ?? null,
      },
      "allow",
      kept.repeated ? "repeated" : "asked",
    );
    return {
      status: "waiting",
      record: null,
      ...(kept.repeated && { repeated: true }),
      request: {
        id: kept.id,
        link: linkOf(kept.id),
        expires_at: kept.expires_at.toISOString(),
      },
    };
  }

  /** What is written down where a press came to nothing. */
  const refusedAs = ({ view, by }: Looked) => ({
    status:
      view.state === "waiting"
        ? (view.blocked?.code ?? "assistants.request_changed")
        : view.state === "not_allowed"
          ? "assistants.not_allowed"
          : `assistants.request_${view.state}`,
    by,
  });

  async function approve(
    principal: Principal,
    requestId: string,
    id: string,
    digest: string,
    asked: Date,
  ): Promise<RequestAnswered> {
    const row = await own(principal, requestId, id, "approve_request");
    const looked = await viewOf(principal, requestId, row);
    const { now, view } = looked;
    const refused = async (how: Looked): Promise<RequestAnswered> => {
      const { status, by } = refusedAs(how);
      await told(principal, requestId, "approve_request", row, "deny", status, {
        by,
      });
      return { answered: false, request: how.view };
    };
    if (now === undefined || view.shown?.digest !== digest)
      return refused(looked);
    await told(
      principal,
      requestId,
      "approve_request",
      row,
      "allow",
      "decided",
    );
    const { facts } = now;
    const { record: recordShown, periods } = now.seen;
    const decided = decidedPart(facts);
    const became: { send?: string | undefined; settled: boolean } = {
      settled: false,
    };
    try {
      await deps.press(
        { ...principal, asked_via: row.door },
        requestId,
        now.action.name,
        {
          ...(row.body as Record<string, unknown>),
          ...(!("records" in now.action.target) && {
            // The request is the press, so whatever is repeated queues one send.
            press_id: row.id,
            // Only where the page said that it deletes. Else the press asks, and stops.
            ...(view.shown.deletes === "delete" &&
              facts.confirm !== undefined && { confirm: facts.confirm }),
            ...(facts.row !== undefined && { row_digest: facts.row.digest }),
          }),
        },
        false,
        asked,
        {
          // The very values that are about to go, and not a second reading of them.
          decided: (found) => {
            if (!same(decidedPart(found), decided)) throw changedUnder();
          },
          settle: async (client, made) => {
            const written =
              "written" in made
                ? writtenOf(
                    made.written,
                    facts.body,
                    holdsTargets(typeOf(now.action)),
                  )
                : undefined;
            if (
              written !== undefined &&
              (!same(written.periods, periods) ||
                written.record?.version !== recordShown?.version ||
                (recordShown?.id != null &&
                  written.record?.id !== recordShown.id))
            )
              throw changedUnder();
            became.send = "send" in made ? made.send : undefined;
            const { switches } = access.toolOf(now.action);
            const outcome = await answer(
              client,
              row,
              { switches },
              {
                ...(became.send !== undefined && { send: became.send }),
                ...(written?.record && { record: written.record.id }),
              },
            );
            if (outcome !== "answered") throw answeredBefore();
            became.settled = true;
          },
        },
      );
    } catch (cause) {
      const failed = cause instanceof ServiceError ? cause : unavailable(cause);
      if (failed.status >= 500 || failed.status === 429) {
        await told(
          principal,
          requestId,
          "approve_request",
          row,
          "deny",
          failed.code,
        );
        throw failed;
      }
      // Whatever stopped it stands now, so the page is told that and not the old state.
      const after = await viewOf(
        principal,
        requestId,
        await again(principal, id),
      );
      return refused(after);
    }
    // A press by this id was made before, so this one did nothing.
    if (!became.settled)
      return refused(
        await viewOf(principal, requestId, await again(principal, id)),
      );
    await told(principal, requestId, "approve_request", row, "allow", "ok", {
      send: became.send,
    });
    return {
      answered: true,
      request: (await viewOf(principal, requestId, await again(principal, id)))
        .view,
    };
  }

  async function decline(
    principal: Principal,
    requestId: string,
    id: string,
  ): Promise<RequestAnswered> {
    const row = await own(principal, requestId, id, "decline_request");
    await told(
      principal,
      requestId,
      "decline_request",
      row,
      "allow",
      "decided",
    );
    const outcome = await answer(pool, row, null);
    const answered = outcome === "answered";
    await told(
      principal,
      requestId,
      "decline_request",
      row,
      answered ? "allow" : "deny",
      answered ? "ok" : "assistants.request_answered",
    );
    return {
      answered,
      request: (await viewOf(principal, requestId, await again(principal, id)))
        .view,
    };
  }

  /** How it stands, for the assistant that asked and no other. */
  async function outcomeFor(
    principal: Principal,
    requestId: string,
    id: string,
  ): Promise<RequestOutcome> {
    const [row] =
      isAssistant(authorizer, principal) && z.uuid().safeParse(id).success
        ? await read(pool, principal.id, id)
        : [];
    if (row === undefined || row.client_id !== clientOf(principal)) {
      await told(
        principal,
        requestId,
        "read_request",
        null,
        "deny",
        "request_not_found",
      );
      throw missing();
    }
    let sent: RequestOutcome["sent"];
    if (row.state === "approved") {
      const { rows } = await pool
        .query<{ status: string; reason: string | null; wrote: boolean }>(
          "select status,reason,wrote from public.action_send where id=$1 and requested_by=$2",
          [row.send_id, principal.id],
        )
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      const [found] = rows;
      sent =
        found === undefined
          ? "done"
          : found.status === "failed" &&
              (found.reason === "sender_failed" || found.wrote)
            ? "unknown"
            : z
                .enum(["pending", "sending", "waiting", "done", "failed"])
                .parse(found.status);
    }
    await told(principal, requestId, "read_request", row, "allow", row.state);
    return {
      id: row.id,
      state: row.state,
      expires_at: row.expires_at.toISOString(),
      ...(row.state === "waiting" && { link: linkOf(row.id) }),
      ...(sent !== undefined && { sent }),
    };
  }

  /**
   * What waits for the person and may be named to them now, the first to run out first.
   * One they may do no more, or whose row is not theirs to see, is not in it, as one that
   * is not there.
   */
  async function waiting(person: Principal): Promise<RequestList["requests"]> {
    const rows = await read(pool, person.id, null);
    const standing = await standings(person, rows);
    return rows.flatMap((row) => {
      const action = actions.get(row.action);
      const { by, theirs, key } = standing.get(row.id) ?? {};
      if (action === undefined || by !== null || theirs !== true) return [];
      const { about, switches } = access.toolOf(action);
      return [
        {
          id: row.id,
          label: calledIn(action),
          key: key ?? null,
          asked_by: askerOf(row.client_id, row.client_name),
          expires_at: row.expires_at.toISOString(),
          in: { name: switches.join(" "), label: about },
        },
      ];
    });
  }

  /** Writes down what nobody answered. Its values were cleared as it was found. */
  async function sweep(person: string | null = null): Promise<number> {
    const { rows } = await pool.query<Row & { request_id: string }>(
      "select * from public.assistant_request_expire($1,$2)",
      [person, SWEPT],
    );
    for (const row of rows)
      await told(
        {
          kind: "person",
          id: row.person_id,
          roles: [],
          attributes: {},
          via: row.door === "assistant" ? "mcp" : "api",
          client_id: row.client_id,
        },
        row.request_id,
        "expire_request",
        row,
        "deny",
        "expired",
      );
    return rows.length;
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;

  return {
    ask,
    approve,
    decline,
    refuser,
    standings,
    /** The person's own page, or for the assistant that asked its outcome and no more. */
    async read(
      principal: Principal,
      requestId: string,
      id: string,
    ): Promise<RequestView | RequestOutcome> {
      if (!ownBrowserSession(principal)) {
        await reading(principal, requestId, "read_request");
        return outcomeFor(principal, requestId, id);
      }
      const row = await own(principal, requestId, id, "read_request");
      const looked = await viewOf(principal, requestId, row);
      await told(
        principal,
        requestId,
        "read_request",
        row,
        looked.view.state === "not_allowed" ? "deny" : "allow",
        looked.view.state === "not_allowed"
          ? "assistants.not_allowed"
          : looked.view.state,
        { by: looked.by },
      );
      return looked.view;
    },
    outcome: async (principal: Principal, requestId: string, id: string) => {
      await reading(principal, requestId, "read_request");
      return outcomeFor(principal, requestId, id);
    },
    async mine(principal: Principal, requestId: string): Promise<RequestList> {
      if (!ownBrowserSession(principal))
        throw new ServiceError(
          403,
          "forbidden",
          "Only a person's own signed-in browser session reads what waits for them.",
        );
      await reading(principal, requestId, "read_request");
      const requests = await waiting(principal);
      await audit
        .record({
          principal,
          requestId,
          action: "view",
          resource: { kind: "assistant_request", id: principal.id },
          decision: "allow",
          status: "ok",
          rows: requests.length,
        })
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      return { requests };
    },
    sweep,
    start() {
      timer ??= setInterval(() => {
        running = sweep().then(
          () => undefined,
          (cause: unknown) => {
            logger.warn(
              "requests that ran out were not written down",
              describeError(cause),
            );
          },
        );
      }, SWEEP_MS);
      timer.unref();
    },
    /** Once the look for what ran out that is under way has ended. */
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
export type AssistantRequests = ReturnType<typeof createAssistantRequests>;
