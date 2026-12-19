import { expect, it } from "vitest";
import type { AccessRoles, Assignment, PersonAccess } from "./access";
import { extrasOf, rightsOf } from "./rights";

type Role = AccessRoles["roles"][number];
const role = (name: string, over: Partial<Role> = {}): Role => ({
  role: name,
  heading: null,
  team: false,
  source: "project",
  scope: null,
  people: 0,
  invited: 0,
  service_accounts: 0,
  admin_actions: [],
  ops_actions: [],
  datasets: 0,
  restricted_datasets: 0,
  restricted_domains: [],
  pages: [],
  reports: [],
  actions: [],
  record_types: [],
  target_folders: [],
  secrets: false,
  policy_tags: [],
  ...over,
});
const rule = (over: Partial<Assignment>) =>
  ({
    id: "a",
    email: "ann@example.test",
    domain: null,
    idp_group: null,
    attributes: {},
    state: "active",
    ...over,
  }) as Assignment;

const viewer = role("viewer", { source: "core", datasets: 7, pages: ["Home"] });
const finance = role("finance_viewer", {
  source: "restricted_data",
  scope: "finance",
  datasets: 2,
  restricted_datasets: 2,
  restricted_domains: ["finance"],
});
const orders = role("sales__orders_budget_owner", {
  source: "target_folder",
  scope: "sales.orders",
  target_folders: ["sales.orders"],
});
const access = (over: Partial<PersonAccess>) =>
  ({
    roles: [viewer, finance, orders],
    assignments: [
      rule({ roles: ["finance_viewer", "sales__orders_budget_owner"] }),
      rule({ email: null, domain: "example.test", roles: ["viewer"] }),
    ],
    together: {
      ...role("together"),
      datasets: 9,
      restricted_datasets: 2,
      restricted_domains: ["finance"],
      pages: ["Home"],
      target_folders: ["sales.orders"],
    },
    hidden_policy_tags: ["salary"],
    row_limits: [],
    attributes: {},
    datasets: 12,
    restricted_datasets: 5,
    truncated: false,
    ...over,
  }) as PersonAccess;
const lines = (
  over: Partial<PersonAccess> = {},
  project: readonly Role[] = [viewer, role("other")],
) =>
  rightsOf(access(over), { roles: project } as AccessRoles, (name) =>
    name === "viewer" ? "Viewer" : name,
  ).map(({ label, value, through }) => [label, value, through]);

it("says the single rights beside a role in words, and leaves the role out", () => {
  expect(extrasOf([viewer, finance, orders], [{ market: ["DK"] }])).toBe(
    "Reads Finance. Sets targets for Sales › Orders. Market: DK",
  );
  expect(extrasOf([viewer], [])).toBe("");
});

it("says nothing of a right the role's own answer does not hold", () => {
  const hidden = role("salary_reader", {
    source: "hidden_values",
    scope: "salary",
  });
  expect(extrasOf([hidden], [])).toBe("");
  expect(
    extrasOf(
      [
        { ...finance, restricted_domains: [] },
        { ...orders, target_folders: [] },
      ],
      [],
    ),
  ).toBe("");
});

it("names what gives each right, and leaves out what every viewer opens", () => {
  expect(lines()).toEqual([
    ["Reads", "All open data", "Viewer, Everyone at example.test"],
    ["Reads", "2 of 5 restricted datasets, in Finance", "finance_viewer"],
    ["Hidden from them", "Salary", ""],
    ["Sets targets for", "Sales › Orders", "Given to this person"],
  ]);
});

it("names a domain only where every restricted dataset is open to them", () => {
  expect(lines({ restricted_datasets: 2 })).toContainEqual([
    "Reads",
    "Finance",
    "Given to this person",
  ]);
  const together = { ...access({}).together, restricted_datasets: 1 };
  const one = { ...finance, restricted_datasets: 1 };
  expect(
    lines({
      roles: [viewer, one, orders],
      together,
      restricted_datasets: 3,
    }),
  ).toContainEqual([
    "Reads",
    "1 of 3 restricted datasets, in Finance",
    "finance_viewer",
  ]);
});

it("names the sign-in rule too when a rule of their own gives the same role", () => {
  const both = ["viewer", "finance_viewer"];
  const said = lines({
    restricted_datasets: 2,
    assignments: [
      rule({ roles: both }),
      rule({ email: null, idp_group: "finance", roles: both }),
    ],
  });
  expect(said).toContainEqual([
    "Reads",
    "7 open datasets",
    "Viewer, given to this person and Group finance",
  ]);
  expect(said).toContainEqual([
    "Reads",
    "Finance",
    "Given to this person and Group finance",
  ]);
});

it("names each role for what is not its own scope, so it can be taken away", () => {
  const opens = (name: string) => ({ ...role(name), reports: ["Board pack"] });
  const reader = { ...finance, reports: ["Board pack"] };
  expect(
    lines({
      roles: [opens("board"), reader, opens("viewer")],
      together: { ...access({}).together, reports: ["Board pack"] },
    }).find(([label]) => label === "Opens"),
  ).toEqual([
    "Opens",
    "Board pack",
    "board, finance_viewer and Viewer, Everyone at example.test",
  ]);
  const does = {
    actions: ["refund"],
    record_types: ["note"],
    ops_actions: ["read" as const],
  };
  const said = lines({
    roles: [viewer, { ...finance, ...does }],
    together: { ...access({}).together, ...does },
  });
  for (const label of ["Runs", "Writes", "Operations"])
    expect(said.find((line) => line[0] === label)?.[2]).toBe("finance_viewer");
});

it("leaves out what every viewer opens only for someone who is a viewer", () => {
  const board = role("board", { pages: ["Home"] });
  const everyone = [{ ...viewer, pages: ["Home"] }, board];
  const together = { ...access({}).together, pages: ["Home"] };
  expect(lines({ roles: [board], together }, everyone)).toContainEqual([
    "Opens",
    "Home",
    "board",
  ]);
  expect(
    lines({ roles: [viewer, board], together }, everyone).filter(
      ([label]) => label === "Opens",
    ),
  ).toEqual([]);
});

it("names the attribute that a right comes with, and no role where none matters", () => {
  const report = { reports: ["Board pack"] };
  const base = [viewer, finance, orders];
  const together = { ...access({}).together, ...report };
  const opens = (roles: Role[], project: Role[] = base) =>
    lines({ roles, together, attributes: { market: ["DK"] } }, project).find(
      ([label]) => label === "Opens",
    )?.[2];
  // Only with the attribute, and only for this role: both are named.
  expect(opens([viewer, { ...finance, ...report }, orders])).toBe(
    "finance_viewer with their Market attribute",
  );
  // Every role they hold gives it: taking a role away would not take it.
  const all = [viewer, finance, orders].map((each) => ({ ...each, ...report }));
  expect(opens(all)).toBe("Their Market attribute, not a role");
  // One role also gives it by itself.
  expect(opens(all, [viewer, { ...finance, ...report }, orders])).toBe(
    "finance_viewer, and their Market attribute",
  );
});

it("says when only several roles together give a right", () => {
  const together = { ...access({}).together, reports: ["Board pack"] };
  expect(lines({ together })).toContainEqual([
    "Opens",
    "Board pack",
    "Several roles together",
  ]);
  expect(lines({ together, truncated: true })).toContainEqual([
    "Opens",
    "Board pack",
    "A role not named here, or several together",
  ]);
});

it("says all data and its parts when no single role opens all of it", () => {
  expect(
    lines({
      roles: [viewer, finance],
      datasets: 9,
      restricted_datasets: 2,
      hidden_policy_tags: [],
      together: { ...access({}).together, target_folders: [] },
    }),
  ).toEqual([
    ["Reads", "All data", "Several roles together"],
    ["Reads", "All open data", "Viewer, Everyone at example.test"],
    ["Reads", "Finance", "Given to this person"],
  ]);
});

it("says so when someone reads no data, and names a role that gives nothing", () => {
  expect(
    lines({
      roles: [role("marketing", { team: true }), role("finance_veiwer")],
      together: role("together"),
      hidden_policy_tags: [],
    }),
  ).toEqual([
    ["Reads", "No data", ""],
    ["Also holds", "finance_veiwer", ""],
  ]);
});

it("says a row limit only where the api names one, and when no value means no rows", () => {
  const limited = lines({
    attributes: { market: ["DK"], typo: ["x"] },
    assignments: [rule({ roles: ["viewer"], attributes: { market: ["DK"] } })],
    row_limits: [
      { attribute: "market", values: ["DK"], datasets: ["sales"] },
      { attribute: "brand", values: [], datasets: ["stock"] },
    ],
  });
  expect(limited.filter(([label]) => label === "Only these rows")).toEqual([
    ["Only these rows", "Market: DK", "Given to this person"],
    ["Only these rows", "Brand: no value given, so no rows", ""],
  ]);
});
