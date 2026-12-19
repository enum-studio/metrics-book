import { session } from "../access/principal.js";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { byTier } from "@metrics-book/charts";
import type { Authorizer } from "../access/authorize.js";
import { teamSuggestion } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { ReportCatalog } from "../access/report-catalog.js";
import { createPersonAccess } from "./access-management.js";
import {
  catalogTag,
  TREE_LIMIT,
  TREE_STATEMENT,
  type TreeRow,
} from "./catalog-tree.js";
import { linked, linkTarget, served } from "./links.js";
import { createRateLimiter } from "./rate-limit.js";
import type { Ui } from "./ui.js";
import { visibleDatasets } from "./visibility.js";
import { visibleReportIds } from "./reports.js";
import {
  type DatasetCatalog,
  ServiceError,
  notFound,
  unavailable,
} from "./query.js";

const target = z.object({
  kind: z.enum(["area", "metric", "report", "page"]),
  target_name: z.string(),
});
export const curationChange = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("replace"),
      role: z.string(),
      revision: z.string().regex(/^(0|[1-9][0-9]*)$/),
      heading: z.string().nullable().optional(),
      items: z.array(
        z.union([z.strictObject({ id: z.uuid() }), target.strict()]),
      ),
    }),
    z.strictObject({
      kind: z.literal("clear"),
      role: z.string(),
      revision: z.string().regex(/^(0|[1-9][0-9]*)$/),
    }),
  ])
  .meta({ id: "CurationChange" });
const storedItem = target.extend({ id: z.uuid(), position: z.number().int() });
const storedHome = z.object({
  role: z.string(),
  heading: z.string().nullable(),
  revision: z.string(),
  items: z.array(storedItem),
});
const metricLink = z.object({
  target_name: z.string(),
  label: z.string(),
  link: z.string().nullable(),
  link_target: linkTarget.nullable(),
});
const slot = z
  .union([
    storedItem.extend({
      label: z.string(),
      link: z.string().nullable(),
      link_target: linkTarget.nullable(),
      metric_count: z.number().optional(),
      metrics: z.array(metricLink).optional(),
    }),
    z.object({
      id: z.uuid(),
      position: z.number(),
      label: z.literal("Unavailable"),
      unavailable: z.literal(true),
    }),
  ])
  .meta({ id: "CurationSlot" });
export const teamHome = storedHome
  .extend({
    items: z.array(slot),
    item_count: z.number(),
    key_numbers: z
      .array(z.object({ dataset: z.string(), metric: z.string() }))
      .optional()
      .describe(
        "On your own home, for a team shell.yml declares: the metrics curated here that lead the home, in this order, less the ones whose number you may not see, at most 8.",
      ),
    declared: z
      .boolean()
      .describe(
        "False for a role that shell.yml does not declare as a team. Its saved home still shows to the people who hold the role, and an admin can only clear it.",
      ),
  })
  .meta({ id: "TeamHome" });
export const curationRead = z
  .object({
    sections: z.array(teamHome),
    fallback: z.boolean(),
    next_cursor: z.string().nullable(),
  })
  .meta({ id: "CurationRead" });
export const curationResult = z
  .object({
    applied: z.literal(true),
    actor: z.string(),
    revision: z.string(),
    affected_count: z.number(),
    changes: z.array(
      z.object({
        kind: z.literal("team_home"),
        id: z.string(),
        revision: z.string(),
      }),
    ),
    diff: z.object({ before: teamHome, after: teamHome }),
  })
  .meta({ id: "CurationResult" });
const queryShape = z.strictObject({
  manage: z.enum(["true", "false"]).default("false"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
const unavailableTarget = () => notFound("curation.target_unavailable");

export function createTeamCuration(deps: {
  pool: Pool;
  authorizer: Authorizer;
  baseUrl: URL;
  catalog: DatasetCatalog;
  reports: ReportCatalog;
  linkPages?: (
    principal: Principal,
  ) => Promise<readonly { path: string; title: string }[]>;
  /** What the project serves; links follow it. */
  ui: Ui;
  /** The teams the project declares, in its order (declaredTeams). */
  teams: readonly string[];
}) {
  const { ui, teams } = deps;
  const unknownTeam = (role: string) =>
    new ServiceError(
      400,
      "curation.unknown_team",
      "Only a team the project declares has a home.",
      undefined,
      {
        field: "role",
        value: role,
        rule: "a team named in teams: of a shell.yml group",
        suggestion: teamSuggestion(teams),
      },
    );
  /** The project's order; a home left for another role comes after, by name. */
  const place = (role: string) => {
    const at = teams.indexOf(role);
    return at < 0 ? teams.length : at;
  };
  const inOrder = (left: string, right: string) =>
    place(left) - place(right) || (left < right ? -1 : left > right ? 1 : 0);
  const run = createPersonAccess(deps);
  const limiter = createRateLimiter(deps.pool);
  async function visibility(principal: Principal) {
    const datasets = await visibleDatasets(
      deps.authorizer,
      deps.catalog,
      principal,
    );
    const reports = await visibleReportIds(
      deps.authorizer,
      {
        names: () => [...deps.reports.keys()],
        attributes: (path) => {
          const report = deps.reports.get(path);
          return Promise.resolve(
            report
              ? {
                  audience: [...report.audience],
                  owner: report.owner,
                  datasets: [...report.datasets],
                }
              : null,
          );
        },
      },
      principal,
    );
    const pages = new Map(
      ((await deps.linkPages?.(principal)) ?? []).map((page) => [
        page.path,
        page.title,
      ]),
    );
    return { datasets, reports, pages };
  }
  async function resolver(
    client: PoolClient,
    { datasets, reports, pages }: Awaited<ReturnType<typeof visibility>>,
  ) {
    const { rows } = await client.query<TreeRow>(TREE_STATEMENT, [
      datasets,
      reports,
      TREE_LIMIT + 1,
    ]);
    const metrics = rows
      .slice(0, TREE_LIMIT)
      .filter(
        (row): row is TreeRow & { dataset: string } =>
          row.kind === "metric" && row.dataset !== null,
      )
      .map((row) => ({
        target_name: `${row.dataset}.${row.name}`,
        label: row.label ?? row.name,
        ...linked(ui, "metric", { dataset: row.dataset, name: row.name }),
        domain: catalogTag(row.attrs, "domain") ?? undefined,
        tier: catalogTag(row.attrs, "tier"),
      }));
    return (item: z.infer<typeof target>) => {
      if (item.kind === "metric") {
        const found = metrics.find(
          (metric) => metric.target_name === item.target_name,
        );
        return found
          ? { kind: item.kind, ...metricLink.parse(found) }
          : undefined;
      }
      if (item.kind === "page") {
        const title = pages.get(item.target_name);
        return title === undefined
          ? undefined
          : {
              ...item,
              label: title,
              ...linked(ui, "page", { path: item.target_name }),
            };
      }
      if (item.kind === "report") {
        const report = deps.reports.get(item.target_name);
        return report && reports.includes(`report:${item.target_name}`)
          ? {
              ...item,
              label: report.label,
              ...linked(ui, "report", { path: item.target_name }),
            }
          : undefined;
      }
      const visible = metrics.filter(
        ({ domain }) =>
          domain === item.target_name ||
          domain?.startsWith(`${item.target_name}.`),
      );
      return visible.length === 0
        ? undefined
        : {
            ...item,
            label: item.target_name,
            // An area has no link kind: ours while the catalog is served.
            link: served(ui, "catalog")
              ? `/catalog?area=${encodeURIComponent(item.target_name)}`
              : null,
            link_target: null,
            metric_count: visible.length,
            metrics: byTier(
              visible.toSorted((left, right) =>
                (left.domain ?? "") < (right.domain ?? "")
                  ? -1
                  : (left.domain ?? "") > (right.domain ?? "")
                    ? 1
                    : 0,
              ),
            )
              .slice(0, 5)
              .map((metric) => metricLink.parse(metric)),
          };
    };
  }
  function redact(
    home: z.infer<typeof storedHome>,
    resolve: Awaited<ReturnType<typeof resolver>>,
    manage: boolean,
  ) {
    const items = home.items.flatMap((item): z.infer<typeof slot>[] => {
      const found = resolve(item);
      return found
        ? [{ id: item.id, position: item.position, ...found }]
        : manage
          ? [
              {
                id: item.id,
                position: item.position,
                label: "Unavailable",
                unavailable: true,
              },
            ]
          : [];
    });
    return {
      ...home,
      items: manage
        ? items
        : items.map((item, position) => ({ ...item, position })),
      item_count: items.length,
      declared: teams.includes(home.role),
    };
  }
  return {
    change: (principal: Principal, requestId: string, body: unknown) =>
      run(
        principal,
        requestId,
        "curation_change",
        async (person) => {
          const parsed = curationChange.safeParse(body);
          if (!parsed.success)
            throw new ServiceError(
              400,
              "invalid_body",
              "Send a typed replace or clear at an explicit revision.",
            );
          // Clearing stays open, so a home left from before can be removed.
          if (
            parsed.data.kind === "replace" &&
            !teams.includes(parsed.data.role)
          )
            throw unknownTeam(parsed.data.role);
          return { ...parsed.data, visibility: await visibility(person) };
        },
        async (
          client,
          person,
          sessionId,
          channel,
          { visibility, ...change },
        ) => {
          const resolve = await resolver(client, visibility);
          if (change.kind === "replace")
            for (const item of change.items)
              if (!("id" in item) && resolve(item) === undefined)
                throw unavailableTarget();
          const { rows } = await client.query<{ result: unknown }>(
            "select curation_apply($1,$2,$3,$4,$5,$6) as result",
            [
              person.id,
              sessionId,
              channel,
              person.client_id,
              requestId,
              JSON.stringify(change),
            ],
          );
          await client.query("set constraints all immediate");
          const evidence = z
            .object({
              before: storedHome,
              after: storedHome,
              changed: z.boolean(),
            })
            .parse(rows[0]?.result);
          const revision = evidence.after.revision;
          return {
            applied: true as const,
            actor: person.id,
            revision,
            affected_count: evidence.changed ? 1 : 0,
            changes: evidence.changed
              ? [{ kind: "team_home" as const, id: change.role, revision }]
              : [],
            diff: {
              before: redact(evidence.before, resolve, true),
              after: redact(evidence.after, resolve, true),
            },
          };
        },
      ),
    read: async (
      principal: Principal,
      requestId: string,
      role: string | null | undefined,
      query: unknown,
    ) => {
      const taken = await limiter
        .take(principal, true)
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      if (!taken.allowed) {
        if (taken.first === true) {
          const connection = principal.connection;
          const sessionId = session(principal);
          await deps.pool
            .query("select curation_refusal($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
              principal.id,
              principal.kind === "person" ? sessionId : null,
              principal.kind === "person"
                ? connection?.kind === "session"
                  ? "web"
                  : "cli"
                : principal.via,
              principal.client_id,
              requestId,
              "rate_limited",
              principal.kind,
              principal.roles,
              "curation_read",
            ])
            .catch((cause: unknown) => {
              throw unavailable(cause);
            });
        }
        throw new ServiceError(
          429,
          "rate_limited",
          `Rate limited. Retry after ${String(taken.retryAfter)} s.`,
          taken.retryAfter,
        );
      }
      const manage = queryShape.safeParse(query).data?.manage === "true";
      return run(
        principal,
        requestId,
        "curation_read",
        async (person) => {
          const parsed = queryShape.safeParse(query);
          if (
            !parsed.success ||
            (role === undefined &&
              Object.keys(parsed.data).some((key) =>
                Object.hasOwn(query ?? {}, key),
              ))
          )
            throw new ServiceError(
              400,
              "invalid_body",
              "Use manage=true, a limit from 1 to 200 and the previous cursor; home has no overrides.",
            );
          return { ...parsed.data, visibility: await visibility(person) };
        },
        async (client, person, sessionId, channel, query) => {
          const resolve = await resolver(client, query.visibility);
          const { rows } = await client.query<{ home: unknown }>(
            `select curation_snapshot(role) as home from team_home where ($1::boolean or role=any($2::text[]))
           and ($3::text is null or role=$3)`,
            [manage, person.roles, role ?? null],
          );
          const homes = rows
            .map(({ home }) => storedHome.parse(home))
            // A cleared home of a role that is no team has nothing to show or remove.
            .filter(
              (home) =>
                teams.includes(home.role) ||
                home.heading !== null ||
                home.items.length > 0,
            );
          // An admin sees every team, the ones nobody has curated included.
          if (manage)
            for (const team of teams)
              if (
                (role == null || role === team) &&
                !homes.some((home) => home.role === team)
              )
                homes.push({
                  role: team,
                  heading: null,
                  revision: "0",
                  items: [],
                });
          const { cursor } = query;
          const sections = homes
            .filter(
              (home) => cursor === undefined || inOrder(home.role, cursor) > 0,
            )
            .sort((left, right) => inOrder(left.role, right.role))
            .map((home) => redact(home, resolve, manage))
            .filter((home) => manage || home.items.length > 0);
          if (typeof role === "string" && sections.length === 0)
            throw manage ? unknownTeam(role) : unavailableTarget();
          const limit = role === undefined ? sections.length : query.limit;
          await client.query("select curation_read($1,$2,$3,$4,$5,$6)", [
            person.id,
            sessionId,
            channel,
            person.client_id,
            requestId,
            role ?? "teams",
          ]);
          return {
            sections: sections.slice(0, limit),
            fallback: sections.length === 0,
            next_cursor:
              sections.length > limit
                ? (sections[limit - 1]?.role ?? null)
                : null,
          };
        },
        manage,
      );
    },
    redact: async (principal: Principal, values: unknown[]) => {
      const homes = values.map((value) => storedHome.parse(value));
      const visible = await visibility(principal);
      const client = await deps.pool.connect();
      try {
        const resolve = await resolver(client, visible);
        return homes.map((home) => redact(home, resolve, true));
      } finally {
        client.release();
      }
    },
  };
}
export type TeamCuration = ReturnType<typeof createTeamCuration>;
