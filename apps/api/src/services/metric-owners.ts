import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import { mayCarryEmail, nameFor, type Principal } from "../access/principal.js";
import { createPersonAccess } from "./access-management.js";
import { catalogTag } from "./catalog-tree.js";
import { metricRecipients, type MetricNotify } from "./metric-recipients.js";
import { type DatasetCatalog, notFound, ServiceError } from "./query.js";
import type { QueryService } from "./query.js";
import type { TagPolicies } from "./query-masking.js";
import { createTargetAccess, type TargetAccess } from "./target-access.js";
import { targetWaits } from "./target-waits.js";
import { authorizeInChunks, visibleDatasets } from "./visibility.js";
import { grantShape } from "../access/database-access.js";
import {
  actionResource,
  RECORD_GRAINS,
  type CatalogRecordType,
} from "../access/page-catalog.js";
import {
  matchedOwnerRoles,
  recordWriteInput,
  type RecordCatalog,
} from "./record-store.js";
import { databaseRateLimitStorage } from "../http/rate-limit-storage.js";
import type { Logger } from "../log.js";
import { peopleQuery } from "./admin-people.js";
import { inputEcho } from "./input-echo.js";

export const metricPeopleResult = z
  .object({
    applied: z.literal(true),
    actor: z.string(),
    affected_count: z.number(),
    changes: z.array(z.object({ kind: z.string(), id: z.string() })),
    diff: z.object({
      before: z.record(z.string(), z.unknown()).nullable(),
      after: z.record(z.string(), z.unknown()).nullable(),
    }),
  })
  .meta({ id: "MetricPeopleResult" });
export const ownerBody = z.strictObject({ email: z.string() });
export const titleBody = z.strictObject({ title: z.string() });
export const metricOwnersAnswer = z
  .object({
    owner_team: z.string().nullable(),
    owner: z
      .object({
        /**
         * Left out where the channel may carry no address, unless it is the
         * reader's own.
         */
        email: z.string().optional(),
        name: z.string().nullable(),
        title: z.string().nullable(),
      })
      .nullable(),
    follower_count: z.number(),
    following: z.boolean(),
    can_assign: z.boolean(),
  })
  .meta({ id: "MetricOwners" });
/**
 * The budget of a metric as the Budget tab needs it: the record type that
 * sets it, the grains and split dimensions it allows, and whether this person
 * may set it. Null when no owner-edited period type lists the metric.
 */
export const metricBudget = z.object({
  record_type: z.string(),
  grains: z.array(z.enum(RECORD_GRAINS)),
  split_by: z.array(z.string()),
  /**
   * How a target reads, from the metric's rollup: tag. A rollup:sum metric
   * reaches an amount over the period; every other one holds a level, which
   * is never spread over days or added up.
   */
  kind: z.enum(["amount", "level"]),
  /** The decimals a target keeps, as the record type's value field declares. */
  scale: z.number().int(),
  /** The metric tag keys whose values name the teams that set it. */
  owners_from: z.array(z.string()),
  can_set: z.boolean(),
  /**
   * The person's role may write the target, but no set_budget action lets them:
   * it is kept for other roles, or the project has none.
   */
  owner_closed: z.boolean(),
});
export const metricOwnerRead = metricOwnersAnswer
  .extend({
    budget: metricBudget
      .extend({
        /**
         * A target the caller saves now is in the plan after the next good
         * run, not minutes after saving: a run since the last good one was
         * never served, or a rollback is. Always false for a caller who may
         * not set it.
         */
        waits_for_run: z.boolean(),
      })
      .nullable(),
  })
  .meta({ id: "MetricOwnerRead" });
export const metricOwnersPage = z.object({
  metrics: z.array(metricOwnersAnswer.extend({ metric: z.string() })),
  next_cursor: z.string().nullable(),
});
export const metricFollowsAnswer = z
  .object({ metrics: z.array(z.string()) })
  .meta({ id: "MetricFollows" });

function bodyValue<T>(shape: z.ZodType<T>, body: unknown): T {
  const parsed = shape.safeParse(body);
  if (!parsed.success)
    throw new ServiceError(
      400,
      "invalid_body",
      "Send the documented JSON object.",
      undefined,
      {
        field: "body",
        value: typeof body,
        rule: "a JSON object with the documented string field",
        suggestion:
          "Send an email field for an owner or a title field for a title.",
      },
    );
  return parsed.data;
}

/**
 * The owners service's one visibility rule for a metric node `n`, given the
 * caller's queryable datasets as `$2`: every dataset it reads is queryable
 * and the metric is not hidden.
 */
const VISIBLE_METRIC = `n.kind='metric' and n.dataset=any($2::text[]) and n.datasets <@ $2::text[] and not (n.attrs @> '{"hidden":true}'::jsonb)`;
/** A metric node `n`'s owner as email, name and title. */
const OWNER_COLUMNS = `o.email,(select u.name from "user" u where public.access_fold(u.email)=o.email order by u.id limit 1) as name,t.title`;
const OWNER_JOINS =
  "left join metric_owner o on o.metric_key=substr(n.id,8) left join person_title t on t.email=o.email";

export function createMetricBudget(
  authorizer: Authorizer,
  records: RecordCatalog = { actions: [], record_types: [] },
) {
  /**
   * The budget block of one metric. The record type is the owner-edited
   * period type that lists the metric's node. can_set asks Cerbos the question
   * a record write asks, on the input the record store builds for that write
   * from the bare name a record holds, and counts an allow only when an owner
   * or admin role explains it, as the record store does. It also asks whether
   * the person may run set_budget, which a project can keep for fewer people,
   * and owner_closed says when that alone stops an owner.
   * Impersonation is read only, so it sets nothing, as the write refuses it.
   * A person the metric's value is withheld from sets nothing either, which
   * openBudget decides once no database client is held.
   */
  return async function budgetOf(
    client: Pick<Pool, "query">,
    person: Principal,
    metric: string,
  ): Promise<z.infer<typeof metricBudget> | null> {
    const { rows } = await client.query<{
      name: string;
      dataset: string;
      additive: boolean;
    }>(
      `select name,dataset,coalesce(attrs->'tags' ? 'rollup:sum',false) as additive from catalog_node where id='metric:' || $1 and kind='metric'`,
      [metric],
    );
    const node = rows[0];
    if (!node) return null;
    const declared = records.record_types.find(
      (
        type,
      ): type is CatalogRecordType & {
        attach: { date: "period" };
        owners_from: string[];
      } =>
        type.edit === "owner" &&
        type.owners_from !== undefined &&
        type.attach?.date === "period" &&
        (type.attach.metrics === "any" ||
          type.attach.metrics.some(
            (entry) =>
              entry.metric === node.name && entry.dataset === node.dataset,
          )),
    );
    if (declared === undefined) return null;
    const block = {
      record_type: declared.name,
      grains: [...(declared.attach.grains ?? RECORD_GRAINS)],
      split_by: [...(declared.split_by?.[node.name] ?? [])],
      kind: node.additive ? ("amount" as const) : ("level" as const),
      scale:
        declared.fields.find((field) => field.name === "value")?.scale ?? 0,
      owners_from: [...declared.owners_from],
    };
    if (person.impersonation)
      return { ...block, can_set: false, owner_closed: false };
    const { resource } = await recordWriteInput(
      client,
      records,
      declared.name,
      node.name,
    );
    const decision = (await authorizer.decide?.(person, "write", resource)) ?? {
      allowed: false,
      outputs: [],
    };
    const owns =
      decision.allowed &&
      matchedOwnerRoles(person.roles, decision.outputs).length > 0;
    const action = records.actions.find(
      ({ name, target }) =>
        name === "set_budget" &&
        "records" in target &&
        target.records === declared.name,
    );
    const runs =
      action !== undefined &&
      (
        await authorizeInChunks(authorizer, person, "run", [
          actionResource(action),
        ])
      ).every(Boolean);
    return {
      ...block,
      can_set: owns && runs,
      owner_closed: owns && !runs,
    };
  };
}

/**
 * The budget block as the person may use it: a write refuses a target whose
 * metric's value is withheld from them, so it is not offered. This only saves
 * a refused write, so a value nobody can decide right now offers nothing and
 * leaves the rest of the answer standing.
 */
export async function openBudget<Budget extends z.infer<typeof metricBudget>>(
  targetAccess: TargetAccess,
  logger: Logger,
  person: Principal,
  metric: string,
  budget: Budget | null,
): Promise<Budget | null> {
  if (budget === null || !(budget.can_set || budget.owner_closed))
    return budget;
  const open = await targetAccess(person, metric).then(
    ({ refusal }) => refusal === null,
    (error: unknown) => {
      logger.warn("Whether a metric's target may be set could not be decided", {
        error: error instanceof Error ? error.name : typeof error,
      });
      return false;
    },
  );
  return open ? budget : { ...budget, can_set: false, owner_closed: false };
}

export function createMetricOwners(deps: {
  pool: Pool;
  logger: Logger;
  authorizer: Authorizer;
  baseUrl: URL;
  catalog: DatasetCatalog;
  /** Decides whether a metric's value, and so its targets, reach the person. */
  queries?: Pick<QueryService, "metricReading">;
  /** The published policies of policy tags; the catalog's by default. */
  tagPolicies?: TagPolicies;
  /** The pages catalog's record types and actions, which decide a budget's setters. */
  records?: RecordCatalog;
}) {
  const budgetOf = createMetricBudget(deps.authorizer, deps.records);
  const targetAccess = createTargetAccess({
    pool: deps.pool,
    authorizer: deps.authorizer,
    ...(deps.tagPolicies && { tagPolicies: deps.tagPolicies }),
    ...(deps.queries && { queries: deps.queries }),
  });
  const run = createPersonAccess(deps);
  const rate = databaseRateLimitStorage(deps.pool, deps.logger);
  async function resources(
    client: Pick<Pool, "query">,
    metric: string,
  ): Promise<AccessResource[]> {
    const { rows } = await client.query<{
      dataset: string;
      datasets: string[];
    }>(
      `select dataset,datasets from catalog_node where id='metric:' || $1 and kind='metric' and not (attrs @> '{"hidden":true}'::jsonb)`,
      [metric],
    );
    const row = rows[0];
    if (!row) return [];
    const asked: AccessResource[] = [];
    for (const name of new Set([row.dataset, ...row.datasets])) {
      const attr = await deps.catalog.attributes(name);
      if (attr === null) return [];
      asked.push({ kind: "dataset", id: name, attr });
    }
    return asked;
  }
  async function mayQuery(person: Principal, asked: AccessResource[]) {
    return (
      asked.length > 0 &&
      (await authorizeInChunks(deps.authorizer, person, "query", asked)).every(
        Boolean,
      )
    );
  }
  function recipient(id: string, grant: unknown): Principal {
    return {
      kind: "person",
      id,
      ...grantShape.parse(grant),
      via: "api",
      client_id: null,
    };
  }
  function assignmentDecisions(
    person: Principal,
    metrics: { metric: string; owner_team: string | null }[],
  ) {
    return deps.authorizer.authorize(
      person,
      "assign_owner",
      metrics.map(({ metric, owner_team }) => ({
        kind: "metric",
        id: metric,
        attr: { owner_team },
      })),
    );
  }
  async function snapshots(
    client: PoolClient,
    person: Principal,
    metrics: string[],
  ) {
    const { rows } = await client.query<{
      metric: string;
      attrs: unknown;
      email: string | null;
      name: string | null;
      title: string | null;
      own: boolean | null;
      follower_count: number;
      following: boolean;
    }>(
      `select substr(n.id,8) as metric,n.attrs,${OWNER_COLUMNS},
      o.email=(select public.access_fold(u.email) from "user" u where u.id=$2) as own,
      (select count(*)::int from metric_follower where metric_key=substr(n.id,8)) as follower_count,
      exists(select from metric_follower where metric_key=substr(n.id,8) and user_id=$2) as following
      from catalog_node n ${OWNER_JOINS}
      where n.id=any(array(select 'metric:' || unnest($1::text[]))) order by n.id`,
      [metrics, person.id],
    );
    const assignable =
      rows.length === 0
        ? []
        : await assignmentDecisions(
            person,
            rows.map((row) => ({
              metric: row.metric,
              owner_team: catalogTag(row.attrs, "owner"),
            })),
          );
    return rows.map((row, index) => ({
      can_assign: assignable[index] === true,
      metric: row.metric,
      owner_team: catalogTag(row.attrs, "owner"),
      owner:
        row.email === null
          ? null
          : {
              ...((row.own === true || mayCarryEmail(person)) && {
                email: row.email,
              }),
              name: row.own === true ? row.name : nameFor(person, row.name),
              title: row.title,
            },
      follower_count: row.follower_count,
      following: row.following,
    }));
  }
  async function readAudit(
    client: PoolClient,
    person: Principal,
    session: string,
    channel: string,
    requestId: string,
    target: string,
    follows = false,
  ) {
    await client.query("select metric_people_read($1,$2,$3,$4,$5,$6,$7)", [
      person.id,
      session,
      channel,
      person.client_id,
      requestId,
      target,
      follows,
    ]);
  }
  async function visible(
    client: PoolClient,
    person: Principal,
    metric: string,
  ) {
    const datasets = await visibleDatasets(
      deps.authorizer,
      deps.catalog,
      person,
      "query",
    );
    const { rows } = await client.query<{ attrs: unknown }>(
      `select n.attrs from catalog_node n where n.id='metric:' || $1 and ${VISIBLE_METRIC}`,
      [metric, datasets],
    );
    if (!rows[0]) throw notFound("metric_not_found");
    return catalogTag(rows[0].attrs, "owner");
  }
  async function apply(
    client: PoolClient,
    person: Principal,
    session: string,
    channel: string,
    requestId: string,
    change: unknown,
  ) {
    const { rows } = await client.query<{ result: unknown }>(
      "select metric_people_apply($1,$2,$3,$4,$5,$6) as result",
      [
        person.id,
        session,
        channel,
        person.client_id,
        requestId,
        JSON.stringify(change),
      ],
    );
    return metricPeopleResult.parse(rows[0]?.result);
  }
  return {
    read: async (principal: Principal, requestId: string, metric: string) => {
      let reader = principal;
      const answer = await run(
        principal,
        requestId,
        "metric_read",
        () => metric,
        async (client, person, session, channel) => {
          reader = person;
          await visible(client, person, metric);
          const row = (await snapshots(client, person, [metric]))[0];
          if (!row) throw new Error("Owner snapshot missing");
          await readAudit(client, person, session, channel, requestId, metric);
          const budget = await budgetOf(client, person, metric);
          return metricOwnerRead.parse({
            ...row,
            budget: budget && {
              ...budget,
              // Only for whoever may save one: it tells how the last run went.
              waits_for_run:
                budget.can_set &&
                (await targetWaits(client, budget.record_type)),
            },
          });
        },
        false,
      );
      // After the transaction: it may compile in anfra, and takes a client of
      // the pool this read held one of.
      const budget = await openBudget(
        targetAccess,
        deps.logger,
        reader,
        metric.slice(metric.indexOf(".") + 1),
        answer.budget,
      );
      return {
        ...answer,
        budget: budget && {
          ...budget,
          waits_for_run: budget.can_set && budget.waits_for_run,
        },
      };
    },
    list: (principal: Principal, requestId: string, query: unknown) =>
      run(
        principal,
        requestId,
        "metric_read",
        () => {
          const parsed = peopleQuery.safeParse(query);
          if (!parsed.success)
            throw new ServiceError(
              400,
              "invalid_body",
              "Use limit from 1 to 200 and the previous next_cursor.",
              undefined,
              {
                field: "query",
                value: inputEcho(query),
                rule: "limit is an integer from 1 to 200; cursor is a previous next_cursor",
                suggestion: "Omit limit and cursor for the first page.",
              },
            );
          return parsed.data;
        },
        async (client, person, session, channel, { limit, cursor }) => {
          const datasets = await visibleDatasets(
            deps.authorizer,
            deps.catalog,
            person,
            "query",
          );
          const { rows } = await client.query<{ metric: string }>(
            `select substr(id,8) as metric from catalog_node where kind='metric' and dataset=any($1::text[]) and datasets <@ $1::text[]
           and not (attrs @> '{"hidden":true}'::jsonb) and ($2::text is null or substr(id,8)>$2) order by id limit $3`,
            [
              datasets,
              cursor === undefined
                ? null
                : Buffer.from(cursor, "base64url").toString(),
              limit + 1,
            ],
          );
          const metrics = await snapshots(
            client,
            person,
            rows.slice(0, limit).map((row) => row.metric),
          );
          await readAudit(
            client,
            person,
            session,
            channel,
            requestId,
            "metrics",
          );
          return {
            metrics,
            next_cursor:
              rows.length > limit
                ? Buffer.from(rows[limit - 1]?.metric ?? "").toString(
                    "base64url",
                  )
                : null,
          };
        },
        false,
      ),
    assign: (
      principal: Principal,
      requestId: string,
      metric: string,
      body: unknown,
      remove = false,
    ) =>
      run(
        principal,
        requestId,
        "metric_owner",
        () => ({
          metric,
          email: remove ? null : bodyValue(ownerBody, body).email,
        }),
        async (client, person, session, channel, { email }) => {
          const owner_team = await visible(client, person, metric);
          const [allowed] = await assignmentDecisions(person, [
            { metric, owner_team },
          ]);
          if (!allowed)
            throw new ServiceError(
              403,
              "forbidden",
              "Ask an admin or the owning team's authorized lead to assign this owner.",
              undefined,
              {
                field: "permission",
                value: person.roles.join(" "),
                rule: "metric/assign_owner",
                suggestion:
                  "Sign in as an admin or a lead named in the metric policy.",
              },
            );
          if (email !== null) {
            const { rows } = await client.query<{ id: string; grant: unknown }>(
              `select u.id,access_person(u.id) as grant from "user" u where access_fold(u.email)=access_fold($1)
               union all select a.email,access_person(a.email,a.provider,true,false,'{}'::text[],false,true)
               from access_assignment a where access_fold(a.email)=access_fold($1) and a.state='pending' and a.expires_at>clock_timestamp()
               and not exists(select from "user" u where access_fold(u.email)=access_fold($1))`,
              [email],
            );
            const asked = await resources(client, metric);
            const allowed = await Promise.all(
              rows.map((row) => mayQuery(recipient(row.id, row.grant), asked)),
            );
            if (!allowed.some(Boolean))
              throw new ServiceError(
                403,
                "access.owner_cannot_query",
                "Choose an owner who may query this metric.",
                undefined,
                {
                  field: "email",
                  value: email,
                  rule: "the owner has current dataset/query permission",
                  suggestion:
                    "Choose a person with query access or invite them with the required dataset roles first.",
                },
              );
          }
          return apply(client, person, session, channel, requestId, {
            kind: "owner",
            metric,
            email,
          });
        },
        false,
      ),
    follow: (
      principal: Principal,
      requestId: string,
      metric: string,
      following: boolean,
    ) =>
      run(
        principal,
        requestId,
        "metric_follow",
        async (person) => {
          const counted = await rate.consume(`metric_follow:${person.id}`, {
            window: 60,
            max: 60,
          });
          if (!counted.allowed)
            throw new ServiceError(
              429,
              "rate_limited",
              "Wait before changing another follow.",
              counted.retryAfter ?? 1,
            );
          return metric;
        },
        async (client, person, session, channel) => {
          if (following) await visible(client, person, metric);
          return apply(client, person, session, channel, requestId, {
            kind: "follow",
            metric,
            following,
          });
        },
        false,
      ),
    follows: (principal: Principal, requestId: string) =>
      run(
        principal,
        requestId,
        "metric_follows",
        () => undefined,
        async (client, person, session, channel) => {
          const datasets = await visibleDatasets(
            deps.authorizer,
            deps.catalog,
            person,
            "query",
          );
          const { rows } = await client.query<{ metric_key: string }>(
            `select f.metric_key from metric_follower f join catalog_node n on n.id='metric:' || f.metric_key
           where f.user_id=$1 and ${VISIBLE_METRIC} order by f.metric_key`,
            [person.id, datasets],
          );
          await readAudit(
            client,
            person,
            session,
            channel,
            requestId,
            "follows",
            true,
          );
          return { metrics: rows.map((row) => row.metric_key) };
        },
        false,
      ),
    title: (
      principal: Principal,
      requestId: string,
      email: string,
      body: unknown,
    ) =>
      run(
        principal,
        requestId,
        "person_title",
        () => ({ email, title: bodyValue(titleBody, body).title }),
        (client, person, session, channel, { title }) =>
          apply(client, person, session, channel, requestId, {
            kind: "title",
            email,
            title,
          }),
      ),
    recipients: async (
      metricKey: string,
      notify: MetricNotify,
      includeDenied = false,
    ): Promise<string[]> => {
      const { rows } = await deps.pool.query<{
        owner: string | null;
        followers: string[];
      }>(
        `select (select u.id from metric_owner o join "user" u on public.access_fold(u.email)=o.email
          where o.metric_key=$1 and not u.banned order by u.id limit 1) as owner,
          array(select f.user_id from metric_follower f join "user" u on u.id=f.user_id where f.metric_key=$1 and not u.banned order by f.user_id) as followers`,
        [metricKey],
      );
      const row = rows[0];
      if (!row) throw new Error("Recipient snapshot missing");
      const candidates = metricRecipients(row.owner, row.followers, notify);
      if (includeDenied || candidates.length === 0) return candidates;
      const asked = await resources(deps.pool, metricKey);
      const people = await deps.pool.query<{ id: string; grant: unknown }>(
        'select id,access_person(id) as grant from "user" where id=any($1::text[]) and not banned',
        [candidates],
      );
      // Cerbos accepts one principal per request. Serialize recipients so a
      // popular metric cannot fill the interactive authorization queue.
      const decisions: boolean[] = [];
      for (const row of people.rows)
        decisions.push(await mayQuery(recipient(row.id, row.grant), asked));
      const allowed = new Set(
        people.rows.filter((_, index) => decisions[index]).map((row) => row.id),
      );
      return candidates.filter((id) => allowed.has(id));
    },
  };
}
export type MetricOwners = ReturnType<typeof createMetricOwners>;

/**
 * The owner of a metric for a plain read through any person channel, such as
 * MCP, which has no web or CLI session for the owners service's own audit.
 * Visibility is the owners service's rule over the caller's `queryable`
 * datasets, decided once per request by the caller. The reader must be a
 * live person, as the owners service requires: a user who is not banned and
 * still has an access grant. Anyone else reads no owner. The email reaches
 * only the channels `mayCarryEmail` names. The caller's audit row (goals)
 * records each owner it discloses. No assignment or follow data. The name
 * follows the rule every name does (nameFor).
 */
export function createMetricOwnerReader(deps: { pool: Pick<Pool, "query"> }) {
  return {
    ownerOf: async (
      principal: Principal,
      metric: string,
      queryable: readonly string[],
    ): Promise<{
      email?: string;
      name: string | null;
      title: string | null;
    } | null> => {
      const { rows } = await deps.pool.query<{
        email: string | null;
        name: string | null;
        title: string | null;
        live: boolean;
      }>(
        `select ${OWNER_COLUMNS},
        exists(select from "user" u where u.id=$3 and not u.banned and public.access_person(u.id) is not null) as live
        from catalog_node n ${OWNER_JOINS}
        where n.id='metric:' || $1 and ${VISIBLE_METRIC}`,
        [metric, queryable, principal.id],
      );
      const row = rows[0];
      if (!row) throw notFound("metric_not_found");
      if (row.email === null || !row.live) return null;
      const name = nameFor(principal, row.name);
      return mayCarryEmail(principal)
        ? { email: row.email, name, title: row.title }
        : { name, title: row.title };
    },
  };
}
