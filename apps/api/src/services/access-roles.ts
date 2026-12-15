import type { Pool } from "pg";
import { z } from "zod";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import {
  actionResource,
  declaredTeams,
  pageResourceOf,
  type PageCatalog,
} from "../access/page-catalog.js";
import { decideTags } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { ReportCatalog } from "../access/report-catalog.js";
import type { DatasetCatalog } from "./query.js";
import { writeRecordTypeResource } from "./record-store.js";
import { authorizeInChunks } from "./visibility.js";

/** Most roles one answer describes, and how many are asked about at a time. */
export const ROLE_LIMIT = 100;
const ROLE_BATCH = 4;
const ADMIN_ACTIONS = [
  "manage_access",
  "impersonate",
  "manage_credentials",
  "revoke_connection",
  "read_access",
  "read_audit",
  "test_alerts",
] as const;
const OPS_ACTIONS = ["read", "queue", "rollback", "discard"] as const;

export const accessRolesResult = z
  .object({
    roles: z.array(
      z.object({
        role: z.string(),
        team: z
          .boolean()
          .describe("True for a role shell.yml declares as a team."),
        heading: z
          .string()
          .nullable()
          .describe("The name a team's home gives it."),
        admin_actions: z
          .array(z.enum(ADMIN_ACTIONS))
          .describe("What it may do as an admin."),
        ops_actions: z
          .array(z.enum(OPS_ACTIONS))
          .describe(
            "Read runs and health, queue a run, roll back, discard deliveries.",
          ),
        /** How many of the project's datasets it queries. */
        datasets: z.number().int(),
        /** How many of those belong to a restricted domain. */
        restricted_datasets: z.number().int(),
        /** The restricted domains it reads a dataset of. */
        restricted_domains: z.array(z.string()),
        /** Titles of the pages it opens; a sub page goes with its page. */
        pages: z.array(z.string()),
        reports: z.array(z.string()),
        /** The project's actions it runs. */
        actions: z.array(z.string()),
        record_types: z
          .array(z.string())
          .describe(
            "The record types it writes. One whose writers follow a metric's owner tag is listed for admin alone.",
          ),
        /** The column policy tags whose real values it sees. */
        policy_tags: z.array(z.string()),
      }),
    ),
    /** How many datasets the project has. */
    datasets: z.number().int(),
    /** How many of them belong to a restricted domain. */
    restricted_datasets: z.number().int(),
    /** True when the project names more roles than one answer describes. */
    truncated: z.boolean(),
  })
  .meta({ id: "AccessRoles" });
export type AccessRoles = z.infer<typeof accessRolesResult>;

/**
 * The roles this project uses, and what each opens by itself. The names come
 * from what the project declares (its teams, its restricted domains, its
 * policy tags, the audiences of its pages and reports and the roles of its
 * actions), from the roles people hold or are invited with, and from the three the core ships. A role only a project's
 * own policy condition names is in none of them, so the list never decides
 * that a role is wrong.
 *
 * Cerbos decides what each opens, as a person who holds that role, no other
 * and no attribute, so the answer stays the policies' own. It grants nothing
 * and tells its reader only names an admin already sees. Calls that overlap
 * share one answer, so a burst asks Cerbos once.
 */
export function createAccessRoles(deps: {
  pool: Pick<Pool, "query">;
  authorizer: Authorizer;
  datasets: Pick<DatasetCatalog, "names" | "attributes">;
  pages: Pick<PageCatalog, "pages" | "shell" | "actions" | "record_types">;
  reports: ReportCatalog;
}) {
  const { pool, authorizer, pages, reports } = deps;
  const pageResource = pageResourceOf(pages);
  const teams = declaredTeams(pages);
  const actionResources = pages.actions.map(actionResource);
  const recordResources = pages.record_types.map(({ name }) =>
    writeRecordTypeResource(pages, name),
  );
  const ownPages = pages.pages.filter((page) => page.parent === null);
  const reportEntries = [...reports].map(([path, report]) => ({
    title: report.label,
    resource: {
      kind: "report" as const,
      id: `report:${path}`,
      attr: {
        audience: [...report.audience],
        owner: report.owner,
        datasets: [...report.datasets],
      },
    },
  }));

  const read = async (): Promise<AccessRoles> => {
    const datasets: AccessResource[] = [];
    for (const id of deps.datasets.names()) {
      const attr = await deps.datasets.attributes(id);
      if (attr !== null) datasets.push({ kind: "dataset", id, attr });
    }
    const domainOf = ({ attr }: AccessResource) =>
      // The catalog sends a dataset without a domain as "", restricted.
      attr.restricted === true &&
      typeof attr.domain === "string" &&
      attr.domain !== ""
        ? [attr.domain]
        : [];
    const { rows } = await pool.query<{
      role: string | null;
      tag: string | null;
      heading: string | null;
    }>(
      `select distinct unnest(roles) as role, null as tag, null as heading
        from access_assignment where state in ('active','pending')
       union all select null, name, null from catalog_node where kind = 'policy_tag'
       union all select role, null, heading from team_home where role = any($1::text[])`,
      [teams],
    );
    const headings = new Map(
      rows.flatMap(({ role, heading }) =>
        role === null || heading === null ? [] : [[role, heading] as const],
      ),
    );
    const tags = rows.flatMap(({ tag }) => (tag === null ? [] : [tag])).sort();
    const named = [
      ...datasets.flatMap(domainOf).map((domain) => `${domain}_viewer`),
      ...tags.map((tag) => `${tag}_reader`),
      ...pages.pages.flatMap(({ audience }) =>
        audience === "everyone" ? [] : audience,
      ),
      ...[...reports.values()].flatMap(({ audience }) => audience),
      ...pages.actions.flatMap((action) => action.roles),
      ...rows.flatMap(({ role }) => (role === null ? [] : [role])),
    ];
    // The core's own and the teams first, so a long list never loses them.
    const all = [
      ...new Set(["admin", "viewer", "ops_reader", ...teams, ...named.sort()]),
    ];
    const describe = async (role: string) => {
      const principal: Principal = {
        kind: "person",
        id: "access-roles",
        roles: [role],
        attributes: {},
        via: "api",
        client_id: null,
      };
      const allowed = async <Action extends string>(
        actions: readonly Action[],
        resource: AccessResource,
      ) => {
        const decided = await Promise.all(
          actions.map((action) =>
            authorizer.authorize(principal, action, [resource]),
          ),
        );
        return actions.filter((_, index) => decided[index]?.[0] === true);
      };
      const [admin, ops, ran, written, queried, viewed, reported, decision] =
        await Promise.all([
          allowed(ADMIN_ACTIONS, { kind: "admin", id: "access", attr: {} }),
          allowed(OPS_ACTIONS, { kind: "ops", id: "stack", attr: {} }),
          authorizeInChunks(authorizer, principal, "run", actionResources),
          authorizeInChunks(authorizer, principal, "write", recordResources),
          authorizeInChunks(authorizer, principal, "query", datasets),
          authorizeInChunks(
            authorizer,
            principal,
            "view",
            ownPages.map(pageResource),
          ),
          authorizeInChunks(
            authorizer,
            principal,
            "view",
            reportEntries.map(({ resource }) => resource),
          ),
          decideTags(authorizer, principal, tags),
        ]);
      const open = datasets.filter((_, index) => queried[index] === true);
      return {
        role,
        team: teams.includes(role),
        heading: headings.get(role) ?? null,
        admin_actions: admin,
        ops_actions: ops,
        datasets: open.length,
        restricted_datasets: open.filter(({ attr }) => attr.restricted === true)
          .length,
        restricted_domains: [...new Set(open.flatMap(domainOf))].sort(),
        pages: ownPages
          .filter((_, index) => viewed[index] === true)
          .map(({ title }) => title),
        reports: reportEntries
          .filter((_, index) => reported[index] === true)
          .map(({ title }) => title),
        actions: pages.actions
          .filter((_, index) => ran[index] === true)
          .map(({ name }) => name),
        record_types: pages.record_types
          .filter((_, index) => written[index] === true)
          .map(({ name }) => name),
        policy_tags: [...decision.unmasked].sort(),
      };
    };
    const asked = all.slice(0, ROLE_LIMIT);
    const roles: AccessRoles["roles"] = [];
    for (let start = 0; start < asked.length; start += ROLE_BATCH)
      roles.push(
        ...(await Promise.all(
          asked.slice(start, start + ROLE_BATCH).map(describe),
        )),
      );
    return {
      roles,
      datasets: datasets.length,
      restricted_datasets: datasets.filter(
        ({ attr }) => attr.restricted === true,
      ).length,
      truncated: all.length > ROLE_LIMIT,
    };
  };
  let running: Promise<AccessRoles> | undefined;
  return () =>
    (running ??= read().finally(() => {
      running = undefined;
    }));
}
