import type { Pool } from "pg";
import { z } from "zod";
import type { Logger } from "../log.js";
import type { ProjectAccess } from "../access/project-access.js";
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
import type { ReadPool } from "./catalog.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { matchedOwnerRoles, writeRecordTypeResource } from "./record-store.js";
import { SECRET_SECTION } from "./secrets.js";
import { withoutLabelTags } from "../access/labels.js";
import { createTargetAccess } from "./target-access.js";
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

/**
 * Where a role's name comes from. The three derived kinds are one right with a
 * scope, which the project's domains, policy tags and metric folders name.
 */
const ROLE_SOURCES = [
  "core",
  "project",
  "restricted_data",
  "hidden_values",
  "target_folder",
  "assignment",
] as const;

const domainCounts = z.record(z.string(), z.number().int());

/** What a role, or a person's roles together, open. */
const rightsShape = z.object({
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
  restricted_domain_datasets: domainCounts.describe(
    "How many datasets of each of those domains it queries. Against the domain's own count, it says whether the domain is open in full.",
  ),
  /** Titles of the pages it opens; a sub page goes with its page. */
  pages: z.array(z.string()),
  reports: z.array(z.string()),
  /** The project's actions it runs. */
  actions: z.array(z.string()),
  record_types: z
    .array(z.string())
    .describe(
      "The record types it writes. One whose writers follow a metric's owner tag is listed for admin alone; target_folders says who else writes it.",
    ),
  target_folders: z
    .array(z.string())
    .describe(
      "The metric folders whose targets it sets, each with the folders below it, such as sales.orders. A folder is listed only where no metric with targets in it has a value withheld from them. Empty for admin, who sets every target.",
    ),
  secrets: z
    .boolean()
    .describe(
      "Opens the Secrets section, which shows no value. The policies decide again which names it lists there.",
    ),
  /** The column policy tags whose real values it sees. */
  policy_tags: z.array(z.string()),
});
type Rights = z.infer<typeof rightsShape>;

export const roleShape = z.object({
  role: z.string(),
  team: z.boolean().describe("True for a role shell.yml declares as a team."),
  heading: z.string().nullable().describe("The name a team's home gives it."),
  source: z
    .enum(ROLE_SOURCES)
    .describe(
      "Where the name comes from: core (ships with the product), project (a team, or named by a page, report or action), restricted_data (one restricted domain), hidden_values (one policy tag), target_folder (one metric folder), or assignment (only someone's access names it).",
    ),
  scope: z
    .string()
    .nullable()
    .describe(
      "The domain, policy tag or metric folder of a role that is one right with a scope, else null.",
    ),
  ...rightsShape.shape,
});

export const accessRolesResult = z
  .object({
    roles: z.array(
      roleShape.extend({
        people: z
          .number()
          .int()
          .describe(
            "How many people hold it now, through any rule. Suspended people and open invitations do not count.",
          ),
        invited: z
          .number()
          .int()
          .describe("How many open invitations would give it."),
        service_accounts: z
          .number()
          .int()
          .describe("How many service accounts declare it."),
      }),
    ),
    /** How many datasets the project has. */
    datasets: z.number().int(),
    /** How many of them belong to a restricted domain. */
    restricted_datasets: z.number().int(),
    restricted_domain_datasets: domainCounts.describe(
      "How many datasets each restricted domain has.",
    ),
    /** True when the project names more roles than one answer describes. */
    truncated: z.boolean(),
  })
  .meta({ id: "AccessRoles" });
export type AccessRoles = z.infer<typeof accessRolesResult>;

/** What one person's roles open: together, and each by itself. */
export const heldRightsShape = z.object({
  roles: z
    .array(roleShape)
    .describe(
      "Each role the person holds and what it opens alone, so a right is given by the roles that list it.",
    ),
  together: rightsShape.describe(
    "What the person can do now. A right no single role lists comes from several together.",
  ),
  hidden_policy_tags: z
    .array(z.string())
    .describe("The policy tags whose real values stay hidden from them."),
  row_limits: z
    .array(
      z.object({
        attribute: z.string(),
        values: z.array(z.string()),
        datasets: z.array(z.string()),
      }),
    )
    .describe(
      "Where the project's row rules limit the rows of a dataset they query: the attribute a rule reads, the person's values and the datasets. No value means no row of those datasets.",
    ),
  datasets: z.number().int().describe("How many datasets the project has."),
  restricted_datasets: z
    .number()
    .int()
    .describe("How many of them belong to a restricted domain."),
  restricted_domain_datasets: domainCounts.describe(
    "How many datasets each restricted domain has.",
  ),
  truncated: z
    .boolean()
    .describe("True when the person holds more roles than one answer lists."),
});
export type HeldRights = z.infer<typeof heldRightsShape>;

const PART = "[a-z][a-z0-9]*(?:_[a-z0-9]+)*";
const FOLDER = new RegExp(`^${PART}(?:[.]${PART})*$`);
const FOLDER_ROLE = "_budget_owner";
/**
 * The folders of a metric's tag that a role can own, with the role's name:
 * sales.orders gives sales and sales.orders. The rule is owner_roles in
 * apps/cli/src/metrics_book/project/owner_policies.py, which writes the names
 * into the catalog; Cerbos decides what such a role writes.
 */
export function folderRoles(tagged: string): [role: string, folder: string][] {
  if (!FOLDER.test(tagged)) return [];
  const parts = tagged.split(".");
  return parts.map((_, index) => {
    const folder = parts.slice(0, index + 1);
    return [`${folder.join("__")}${FOLDER_ROLE}`, folder.join(".")];
  });
}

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
 *
 * `held` answers the same question for one person's own roles and attributes:
 * what they open together, and what each role opens by itself.
 */
export function createAccessRoles(deps: {
  pool: Pick<Pool, "query"> & ReadPool;
  authorizer: Authorizer;
  logger: Logger;
  /** Decides whether a metric's value, and so its targets, reach the person. */
  queries?: Pick<QueryService, "metricReading">;
  datasets: Pick<DatasetCatalog, "names" | "attributes" | "rowRules">;
  pages: Pick<PageCatalog, "pages" | "shell" | "actions" | "record_types">;
  reports: ReportCatalog;
  access: Pick<ProjectAccess, "serviceAccounts">;
}) {
  const { pool, authorizer, pages, reports, logger } = deps;
  const targetAccess = createTargetAccess({
    pool,
    authorizer,
    ...(deps.queries && { queries: deps.queries }),
  });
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

  /** Setting a target takes this action too, as metric-owners.ts asks it. */
  const setting = new Map(
    pages.actions.flatMap((action) =>
      action.name === "set_budget" && "records" in action.target
        ? [[action.target.records, actionResource(action)] as const]
        : [],
    ),
  );
  // A metric two datasets declare gives a record no tags (recordWriteInput in
  // record-store.ts), so it names no folder here either.
  const targets = pages.record_types.flatMap((type) => {
    const listed = type.attach?.metrics;
    if (type.owners_from === undefined || !Array.isArray(listed)) return [];
    const { owners_from } = type;
    return listed
      .filter(
        ({ metric }) =>
          listed.filter((each) => each.metric === metric).length === 1,
      )
      .map(({ dataset, metric }) => ({
        type: type.name,
        owners_from,
        metric,
        id: `metric:${dataset}.${metric}`,
      }));
  });

  type Folder = {
    folder: string;
    /** The write of one metric in it, which stands for the policies. */
    write: AccessResource;
    run: AccessResource;
    /** Every metric with targets in it: each value may be withheld. */
    metrics: Set<string>;
  };
  /** The folders a role can own. */
  const readFolders = async () => {
    const folders = new Map<string, Folder>();
    if (targets.length === 0) return folders;
    const { rows } = await pool.query<{ id: string; tags: unknown }>(
      "select id, attrs->'tags' as tags from catalog_node where kind = 'metric' and id = any($1::text[])",
      [targets.map(({ id }) => id)],
    );
    const tagsOf = new Map(
      rows.map(({ id, tags }) => {
        const parsed = z.array(z.string()).safeParse(tags);
        return [id, parsed.success ? withoutLabelTags(parsed.data) : []];
      }),
    );
    for (const { type, owners_from, metric, id } of targets) {
      const run = setting.get(type);
      if (run === undefined) continue;
      const metric_tags = [...(tagsOf.get(id) ?? [])].sort();
      for (const key of owners_from)
        for (const tag of metric_tags)
          if (tag.startsWith(`${key}:`))
            for (const [role, folder] of folderRoles(
              tag.slice(key.length + 1),
            )) {
              const found = folders.get(role);
              if (found) found.metrics.add(metric);
              else
                folders.set(role, {
                  folder,
                  run,
                  write: writeRecordTypeResource(pages, type, undefined, {
                    owners_from,
                    metric,
                    metric_tags,
                  }),
                  metrics: new Set([metric]),
                });
            }
    }
    return folders;
  };

  const domainOf = ({ attr }: AccessResource) =>
    // The catalog sends a dataset without a domain as "", restricted.
    attr.restricted === true &&
    typeof attr.domain === "string" &&
    attr.domain !== ""
      ? [attr.domain]
      : [];

  const countByDomain = (of: readonly AccessResource[]) => {
    const counts = new Map<string, number>();
    for (const domain of of.flatMap(domainOf))
      counts.set(domain, (counts.get(domain) ?? 0) + 1);
    return Object.fromEntries(counts);
  };

  /** What the project has to give, read once for every role of an answer. */
  const readProject = async () => {
    const datasets: AccessResource[] = [];
    for (const id of deps.datasets.names()) {
      const attr = await deps.datasets.attributes(id);
      if (attr !== null) datasets.push({ kind: "dataset", id, attr });
    }
    const [{ rows }, folders] = await Promise.all([
      pool.query<{ tag: string | null; role: string; heading: string | null }>(
        `select name as tag, null as role, null as heading from catalog_node where kind = 'policy_tag'
         union all select null, role, heading from team_home where role = any($1::text[])`,
        [teams],
      ),
      readFolders(),
    ]);
    const tags = rows.flatMap(({ tag }) => (tag === null ? [] : [tag])).sort();
    const domains = [...new Set(datasets.flatMap(domainOf))].sort();
    const scoped = new Map<
      string,
      { source: (typeof ROLE_SOURCES)[number]; scope: string }
    >([
      ...[...folders].map(
        ([role, { folder }]) =>
          [role, { source: "target_folder", scope: folder }] as const,
      ),
      ...tags.map(
        (tag) =>
          [`${tag}_reader`, { source: "hidden_values", scope: tag }] as const,
      ),
      ...domains.map(
        (domain) =>
          [
            `${domain}_viewer`,
            { source: "restricted_data", scope: domain },
          ] as const,
      ),
    ]);
    const named = new Set([
      ...teams,
      ...pages.pages.flatMap(({ audience }) =>
        audience === "everyone" ? [] : audience,
      ),
      ...[...reports.values()].flatMap(({ audience }) => audience),
      ...pages.actions.flatMap((action) => action.roles),
    ]);
    const headings = new Map(
      rows.flatMap(({ tag, role, heading }) =>
        tag !== null || heading === null ? [] : [[role, heading] as const],
      ),
    );
    return { datasets, tags, folders, scoped, named, headings };
  };
  type Project = Awaited<ReturnType<typeof readProject>>;

  const originOf = (role: string, { scoped, named }: Project) =>
    CORE_ROLES.includes(role)
      ? { source: "core" as const, scope: null }
      : (scoped.get(role) ?? {
          source: named.has(role)
            ? ("project" as const)
            : ("assignment" as const),
          scope: null,
        });

  /**
   * Whether a metric's value reaches this person, as the write asks before it
   * sets a target (refuseBlindTarget in actions.ts). A value nobody can decide
   * right now counts as withheld: the write would fail too.
   */
  const reads = (principal: Principal, metric: string) =>
    targetAccess(principal, metric).then(
      ({ refusal }) => refusal === null,
      (error: unknown) => {
        logger.warn(
          "Whether a metric's target may be set could not be decided",
          { error: error instanceof Error ? error.name : typeof error },
        );
        return false;
      },
    );

  /**
   * Whether this person sets the targets of a folder, decided as the write
   * itself is (decideWrite in record-store.ts): the allow must rest on a role
   * that owns it, the action must be theirs to run, and no metric's value in
   * it may be withheld from them.
   */
  const setsTargets = async (
    principal: Principal,
    { write, run, metrics }: Folder,
    open: (metric: string) => Promise<boolean>,
  ) => {
    const decision = (await authorizer.decide?.(principal, "write", write)) ?? {
      allowed: false,
      outputs: [],
    };
    if (
      !decision.allowed ||
      matchedOwnerRoles(principal.roles, decision.outputs).length === 0
    )
      return false;
    const [runs = false] = await authorizer.authorize(principal, "run", [run]);
    if (!runs) return false;
    // One after another, and no further than the first withheld value.
    for (const metric of metrics) if (!(await open(metric))) return false;
    return true;
  };

  /** What these roles and attributes open, as Cerbos decides it. */
  const rightsOf = async (
    principal: Principal,
    { datasets, tags, folders }: Project,
  ): Promise<{ rights: Rights; open: AccessResource[] }> => {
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
    // A folder is asked about only for who holds its role. The questions share
    // a kind and id, which Cerbos takes once in a batch, so each goes alone,
    // one after another: a person may hold a role for every folder.
    const owned = principal.roles.flatMap((role) => {
      const found = folders.get(role);
      return found === undefined ? [] : [found];
    });
    const [
      admin,
      ops,
      ran,
      written,
      targeted,
      queried,
      viewed,
      reported,
      decision,
      secrets,
    ] = await Promise.all([
      allowed(ADMIN_ACTIONS, { kind: "admin", id: "access", attr: {} }),
      allowed(OPS_ACTIONS, { kind: "ops", id: "stack", attr: {} }),
      authorizeInChunks(authorizer, principal, "run", actionResources),
      authorizeInChunks(authorizer, principal, "write", recordResources),
      (async () => {
        // A folder and the folders below it share their metrics.
        const asked = new Map<string, Promise<boolean>>();
        const open = (metric: string) => {
          const before = asked.get(metric);
          if (before !== undefined) return before;
          const reading = reads(principal, metric);
          asked.set(metric, reading);
          return reading;
        };
        const sets: string[] = [];
        for (const each of owned)
          if (await setsTargets(principal, each, open)) sets.push(each.folder);
        return sets;
      })(),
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
      allowed(["open"], SECRET_SECTION),
    ]);
    const open = datasets.filter((_, index) => queried[index] === true);
    const rights = {
      admin_actions: admin,
      ops_actions: ops,
      datasets: open.length,
      restricted_datasets: open.filter(({ attr }) => attr.restricted === true)
        .length,
      restricted_domains: [...new Set(open.flatMap(domainOf))].sort(),
      restricted_domain_datasets: countByDomain(open),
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
      target_folders: targeted.sort(),
      secrets: secrets.length > 0,
      policy_tags: [...decision.unmasked].sort(),
    };
    return { rights, open };
  };

  /** Each role by itself, a few at a time. */
  const describeRoles = async (
    roles: readonly string[],
    project: Project,
    person: Pick<Principal, "id" | "attributes"> = {
      id: "access-roles",
      attributes: {},
    },
  ) => {
    const described: z.infer<typeof roleShape>[] = [];
    for (let start = 0; start < roles.length; start += ROLE_BATCH)
      described.push(
        ...(await Promise.all(
          roles.slice(start, start + ROLE_BATCH).map(async (role) => ({
            role,
            team: teams.includes(role),
            heading: project.headings.get(role) ?? null,
            ...originOf(role, project),
            ...(await rightsOf(asPerson({ ...person, roles: [role] }), project))
              .rights,
          })),
        )),
      );
    return described;
  };
  const totals = ({ datasets }: Project) => ({
    datasets: datasets.length,
    restricted_datasets: datasets.filter(({ attr }) => attr.restricted === true)
      .length,
    restricted_domain_datasets: countByDomain(datasets),
  });

  const read = async (): Promise<AccessRoles> => {
    const [project, { rows }] = await Promise.all([
      readProject(),
      // access_person is what a person's next request gets: every rule that
      // matches them, and nothing once they are suspended.
      pool.query<{ role: string; people: number; invited: number }>(
        `select role, sum(people)::int as people, sum(invited)::int as invited from (
           select role, 1 as people, 0 as invited
             from "user" u, jsonb_array_elements_text(access_person(u.id)->'roles') as role
           union all select role, 0, case when state = 'pending' and expires_at > now() then 1 else 0 end
             from access_assignment, unnest(roles) as role
            where state in ('active', 'pending')
         ) as held group by role`,
      ),
    ]);
    const held = new Map(rows.map((row) => [row.role, row]));
    const accounts = [...deps.access.serviceAccounts.values()];
    const names = [
      ...new Set([...project.named, ...project.scoped.keys(), ...held.keys()]),
    ].sort();
    const isFolder = (role: string) =>
      project.scoped.get(role)?.source === "target_folder";
    const inUse = (role: string) =>
      held.has(role) || accounts.some(({ roles }) => roles.includes(role));
    // The core's own and the teams first, then what somebody holds, so a long
    // list never loses them. The folders nobody holds a role for come last: a
    // project has one role for each.
    const all = [
      ...new Set([
        ...CORE_ROLES,
        ...teams,
        ...names.filter((role) => !isFolder(role) && inUse(role)),
        ...names.filter((role) => isFolder(role) && inUse(role)),
        ...names.filter((role) => !isFolder(role)),
        ...names.filter(isFolder),
      ]),
    ];
    const described = await describeRoles(all.slice(0, ROLE_LIMIT), project);
    return {
      roles: described.map((each) => ({
        ...each,
        people: held.get(each.role)?.people ?? 0,
        invited: held.get(each.role)?.invited ?? 0,
        service_accounts: accounts.filter(({ roles }) =>
          roles.includes(each.role),
        ).length,
      })),
      ...totals(project),
      truncated: all.length > ROLE_LIMIT,
    };
  };
  const readHeld = async (
    person: Pick<Principal, "id" | "roles" | "attributes">,
  ): Promise<HeldRights> => {
    const project = await readProject();
    const { rights: together, open } = await rightsOf(
      asPerson(person),
      project,
    );
    const roles = await describeRoles(
      person.roles.slice(0, ROLE_LIMIT),
      project,
      person,
    );
    const limits = new Map<string, string[]>();
    for (const { id } of open)
      for (const attribute of new Set(
        (deps.datasets.rowRules?.(id) ?? []).map((rule) => rule.attribute),
      ))
        limits.set(attribute, [...(limits.get(attribute) ?? []), id]);
    return {
      roles,
      together,
      hidden_policy_tags: project.tags.filter(
        (tag) => !together.policy_tags.includes(tag),
      ),
      row_limits: [...limits]
        .map(([attribute, datasets]) => ({
          attribute,
          values: Object.hasOwn(person.attributes, attribute)
            ? [...(person.attributes[attribute] ?? [])]
            : [],
          datasets: datasets.sort(),
        }))
        .sort((a, b) => (a.attribute < b.attribute ? -1 : 1)),
      ...totals(project),
      truncated: person.roles.length > ROLE_LIMIT,
    };
  };
  let running: Promise<AccessRoles> | undefined;
  let turn: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  return {
    list: () =>
      (running ??= read().finally(() => {
        running = undefined;
      })),
    /**
     * One person at a time, and at most HELD_WAITING behind: each asks Cerbos
     * some hundred questions, and every request of every reader shares that
     * queue. Null when the line is full.
     */
    held: (
      person: Pick<Principal, "id" | "roles" | "attributes">,
    ): Promise<HeldRights> | null => {
      if (waiting > HELD_WAITING) return null;
      waiting += 1;
      const mine = turn
        .then(() => readHeld(person))
        .finally(() => {
          waiting -= 1;
        });
      turn = mine.catch(() => undefined);
      return mine;
    },
  };
}
export type AccessRolesReader = ReturnType<typeof createAccessRoles>;

const CORE_ROLES: readonly string[] = ["admin", "viewer", "ops_reader"];
/** How many reads of one person's rights wait while another runs. */
export const HELD_WAITING = 10;
const asPerson = ({
  id,
  roles,
  attributes,
}: Pick<Principal, "id" | "roles" | "attributes">): Principal => ({
  kind: "person",
  id,
  roles: [...roles],
  attributes,
  via: "api",
  client_id: null,
});
