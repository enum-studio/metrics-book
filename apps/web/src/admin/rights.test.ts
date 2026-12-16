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
const project = { roles: [viewer, role("other")] };
const lines = (over: Partial<PersonAccess> = {}) =>
  rightsOf(access(over), project as AccessRoles, (name) =>
    name === "viewer" ? "Viewer" : name,
  ).map(({ label, value, through }) => [label, value, through]);

it("says the single rights beside a role in words, and leaves the role out", () => {
  expect(extrasOf([viewer, finance, orders], [{ market: ["DK"] }])).toBe(
    "Reads Finance. Sets targets for Sales › Orders. Market: DK",
  );
  expect(extrasOf([viewer], [])).toBe("");
});

it("names what gives each right, and leaves out what every viewer opens", () => {
  expect(lines()).toEqual([
    ["Reads", "All open data", "Viewer, Everyone at example.test"],
    ["Reads", "Finance", "Given to this person"],
    ["Hidden from them", "Salary", ""],
    ["Sets targets for", "Sales › Orders", "Given to this person"],
  ]);
});

it("names the sign-in rule too when a rule of their own gives the same role", () => {
  const both = ["viewer", "finance_viewer"];
  const said = lines({
    assignments: [
      rule({ roles: both }),
      rule({ email: null, idp_group: "finance", roles: both }),
    ],
  });
  expect(said).toContainEqual([
    "Reads",
    "All open data",
    "Viewer, given to this person and Group finance",
  ]);
  expect(said).toContainEqual([
    "Reads",
    "Finance",
    "Given to this person and Group finance",
  ]);
});

it("names the roles first when a page comes from a role and from their own right", () => {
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
    "board, Viewer, Everyone at example.test and given to this person",
  ]);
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
