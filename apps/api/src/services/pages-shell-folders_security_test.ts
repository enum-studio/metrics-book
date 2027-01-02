import { expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import { isServed, type PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { createPageService } from "./pages.js";

/*
 * Folders in a menu group: a folder's name and icon reach only who may open
 * something in it, in the web shell's answer and in every other.
 */

const person = (...roles: string[]) =>
  ({
    kind: "person",
    id: "u1",
    roles,
    attributes: {},
    via: "browser",
    connection: { kind: "session" },
    client_id: null,
  }) as unknown as Principal;
const visitor = {
  kind: "anonymous",
  id: "anonymous",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
} as unknown as Principal;

const page = (path: string) => ({
  path,
  title: path,
  kind: "dashboard",
  parameter: null,
  parent: null,
  subpages: [],
  audience: "everyone",
  sections: [],
});
const planning = {
  name: "planning",
  label: "Planning",
  owner: "owner@example.com",
  contract: "trial-1",
  origin: "https://planning.example.com",
  permissions: {
    see: { label: "See targets", roles: ["viewer"] },
    edit: { label: "Change targets", roles: ["planner"] },
  },
  screens: {
    targets: { label: "Targets", path: "/targets", permission: "see" },
    drafts: { label: "Drafts", path: "/drafts", permission: "edit" },
  },
};

const orders = { name: "Orders", icon: "package" };
const secret = { name: "Takeover plans", icon: "coins" };
type Group = { name: string; teams?: string[]; pages: unknown[] };

/** The service over these groups, as the compiled catalog holds them. */
function service(groups: Group[], refused: string[] = []) {
  const authorizer = {
    // An app and its permissions carry the roles that hold them, as Cerbos reads them.
    authorize: (
      who: Principal,
      _action: unknown,
      asked: { id: string; attr?: { roles?: string[] } }[],
    ) =>
      Promise.resolve(
        asked.map(
          ({ id, attr }) =>
            !refused.includes(id) &&
            (attr?.roles?.some((role) => who.roles.includes(role)) ?? true),
        ),
      ),
  } as unknown as Authorizer;
  const audit: AuditLog = { record: () => Promise.resolve() };
  return createPageService({
    pages: {
      shell: {
        groups: groups.map((group) => ({
          ...group,
          pages: group.pages.filter((entry) => isServed(entry as string)),
        })),
        filters: [],
        exports: [],
        csv: true,
        ui: { enabled: true, sections: { off: [] }, links: {} },
      },
      placed_apps: groups.map(({ pages }) => pages),
      pages: ["front", "orders/late", "orders/new", "takeover/plan"].map(page),
      apps: [planning],
      actions: [],
      record_types: [],
      goals: [{ year: 2026, file: "goals/2026.yml" }],
    } as unknown as PageCatalog,
    pool: { query: () => Promise.resolve({ rows: [] }) },
    authorizer,
    catalog: { names: () => [], attributes: () => Promise.resolve({}) },
    catalogService: {},
    audit,
  } as unknown as Parameters<typeof createPageService>[0]);
}
const told = async (
  who: Principal,
  groups: Group[],
  refused: string[] = [],
) => {
  const pages = service(groups, refused);
  const web = await pages.getWebShell(who);
  return { web, all: JSON.stringify([web, await pages.getShell(who)]) };
};
const folders = (web: Awaited<ReturnType<typeof told>>["web"]) =>
  web.groups.flatMap(({ pages }) =>
    pages.map((entry) => [
      "title" in entry ? entry.path : `${entry.app}/${entry.screen ?? ""}`,
      entry.folder?.name,
    ]),
  );

const PAGES: Group[] = [
  {
    name: "Sales",
    pages: [
      "front",
      { page: "orders/late", folder: orders },
      { page: "orders/new", folder: orders },
      { page: "takeover/plan", folder: secret },
    ],
  },
];

it("names the folder on each page the reader may open in it", async () => {
  const { web } = await told(person("viewer"), PAGES, ["page:orders/new"]);
  expect(web.groups[0]?.pages.map(({ folder }) => folder)).toEqual([
    undefined,
    orders,
    secret,
  ]);
});

it.each([
  ["a person", person("viewer")],
  ["a visitor of an open demo", visitor],
])(
  "says nothing of a folder none of whose pages %s may open",
  async (_, who) => {
    const { web, all } = await told(who, PAGES, ["page:takeover/plan"]);
    expect(folders(web)).toEqual([
      ["front", undefined],
      ["orders/late", "Orders"],
      ["orders/new", "Orders"],
    ]);
    expect(all).not.toContain(secret.name);
    expect(all).not.toContain(secret.icon);
  },
);

it("says nothing of a folder of app screens the reader does not hold", async () => {
  const groups: Group[] = [
    {
      name: "Planning",
      pages: [
        { app: "planning", screen: "targets", folder: orders },
        { app: "planning", screen: "drafts", folder: orders },
        { app: "planning", screen: "drafts", folder: secret },
      ],
    },
  ];
  const held = await told(person("viewer"), groups);
  expect(folders(held.web)).toEqual([["planning/targets", "Orders"]]);
  expect(held.all).not.toContain(secret.name);
  // Anything but the web app's own answer has no app, so no folder of them.
  const plain = await service(groups).getShell(person("viewer"));
  expect(JSON.stringify(plain)).not.toContain(orders.name);
});

/** Goals beside one page in a folder, in a group of the team or of nobody. */
const withGoals = (teams?: string[]): Group[] => [
  {
    name: "Supply",
    ...(teams !== undefined && { teams }),
    pages: [
      "front",
      { page: "takeover/plan", folder: secret },
      { app: "goals", folder: secret },
    ],
  },
];

it.each([
  ["a person of another team", person("viewer"), ["supply"]],
  ["the team's own member", person("supply"), ["supply"]],
  ["a person, in a group of no team", person("viewer"), undefined],
  ["a visitor, in a group of no team", visitor, undefined],
])(
  "puts Goals outside a folder in which %s may open nothing else",
  async (_, who, teams) => {
    const { web, all } = await told(who, withGoals(teams), [
      "page:takeover/plan",
    ]);
    expect(folders(web)).toEqual([
      ["front", undefined],
      ["goals", undefined],
    ]);
    expect(all).not.toContain(secret.name);
    expect(all).not.toContain(secret.icon);
  },
);

it("keeps Goals in its folder for an admin", async () => {
  const { web } = await told(person("admin"), withGoals(["supply"]), [
    "page:takeover/plan",
  ]);
  expect(folders(web)).toContainEqual(["goals", secret.name]);
});

it.each([[["supply"]], [undefined]])(
  "keeps Goals in its folder for a reader who may open a page there, teams: %s",
  async (teams) => {
    const { web } = await told(person("viewer"), withGoals(teams));
    expect(folders(web)).toContainEqual(["goals", secret.name]);
  },
);
