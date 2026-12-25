import { expect, it } from "vitest";
import type { AccessRoles, Assignment, PersonAccess } from "./access";
import { attributesOf, attributesText } from "./access";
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
  restricted_domain_datasets: {},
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
  restricted_domain_datasets: { finance: 2 },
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
      restricted_domain_datasets: { finance: 2 },
      pages: ["Home"],
      target_folders: ["sales.orders"],
    },
    unread_target_folders: [],
    hidden_policy_tags: ["salary"],
    row_limits: [],
    attributes: {},
    datasets: 12,
    restricted_datasets: 5,
    // Finance has more than they read, and one domain is closed to them.
    restricted_domain_datasets: { finance: 4, people: 1 },
    truncated: false,
    ...over,
  }) as PersonAccess;
const lines = (
  over: Partial<PersonAccess> = {},
  project: readonly Role[] = [viewer, role("other")],
) =>
  rightsOf(access(over), { roles: project } as AccessRoles, (name) =>
    name === "viewer" ? "Viewer" : name,
  ).map(({ label, value, note, through }) => [
    label,
    note === undefined ? value : `${value}, ${note}`,
    through,
  ]);
const LIMIT = "except for metrics whose values they cannot see";

it("says the single rights beside a role in words, and leaves the role out", () => {
  expect(
    extrasOf([viewer, finance, orders], [{ market: ["DK"] }], { finance: 2 }),
  ).toBe(
    `Reads Finance. Sets targets for Sales › Orders, ${LIMIT}. Market: DK`,
  );
  expect(extrasOf([viewer], [], {})).toBe("");
});

it("shows the number a person has: the largest, and none beside a list", () => {
  expect(extrasOf([], [{ limit: 1000 }, { limit: 5000 }], {})).toBe(
    "Limit: 5000",
  );
  expect(extrasOf([], [{ limit: 0 }], {})).toBe("Limit: 0");
  for (const mixed of [
    [{ limit: 1000 }, { limit: ["DK"] }],
    [{ limit: [] }, { limit: 1000 }, { limit: 2000 }],
  ])
    expect(extrasOf([], mixed, {})).toBe("Limit: none");
});

it("reads the text of attributes back as they were, numbers as numbers", () => {
  const attributes = {
    markets: ["DK", "SE"],
    none: [],
    digits: ["1000"],
    refund_limit: 1000,
    share: 0.5,
    below: -2,
    tiny: 1e-7,
    largest: 2 ** 53 - 1,
  };
  const text = attributesText(attributes);
  expect(text).toContain("refund_limit = 1000");
  expect(text).toContain("digits: 1000");
  expect(attributesOf(text)).toEqual(attributes);
  // A text that reads as a number is shown as text.
  expect(extrasOf([], [{ limit: ["1000", "DK"] }], {})).toBe(
    'Limit: "1000" and DK',
  );
  // By the sign that comes first.
  expect(attributesOf("note: a=b")).toEqual({ note: ["a=b"] });
});

it("keeps every unchanged line as it is stored, and a name that holds a sign", () => {
  const stored = {
    "team:north": ["DK"],
    "a = b": ["x"],
    "limit = 5": 1000,
    names: ["Berg, Ida", " spaced "],
    lines: ["one\ntwo"],
    markets: ["DK"],
  };
  const text = attributesText(stored);
  expect(attributesOf(text, stored)).toEqual(stored);
  expect(
    attributesOf(text.replace("markets: DK", "markets: DK, SE"), stored),
  ).toEqual({ ...stored, markets: ["DK", "SE"] });
  // Its own line changed: the name is still the stored one.
  expect(
    attributesOf(
      text
        .replace("team:north: DK", "team:north: DK, SE")
        .replace("limit = 5 = 1000", "limit = 5 = 2000"),
      stored,
    ),
  ).toEqual({ ...stored, "team:north": ["DK", "SE"], "limit = 5": 2000 });
  // A line that was taken out is gone.
  expect(attributesOf("markets: DK", stored)).toEqual({ markets: ["DK"] });
});

it.each([
  "limit = x",
  "limit =",
  "limit = 1,000",
  "limit = 1000 DKK",
  "limit = 0x10",
  "limit = Infinity",
  "limit = 10:30",
  "= 1000",
])("refuses %s with a sentence", (line) => {
  expect(() => attributesOf(`markets: DK\n${line}`)).toThrow(
    `"${line}" is not a name and a number. Write a number as refund_limit = 1000`,
  );
});

it("says nothing of a right the role's own answer does not hold", () => {
  const hidden = role("salary_reader", {
    source: "hidden_values",
    scope: "salary",
  });
  expect(extrasOf([hidden], [], {})).toBe("");
  expect(
    extrasOf(
      [
        { ...finance, restricted_domains: [] },
        { ...orders, target_folders: [] },
      ],
      [],
      { finance: 2 },
    ),
  ).toBe("");
});

it("does not say a domain is read where only some of its datasets open", () => {
  const people = { ...finance, scope: "people", role: "people_viewer" };
  const all = {
    ...people,
    restricted_domains: ["people"],
    restricted_domain_datasets: { people: 1 },
  };
  expect(extrasOf([finance, all], [], { finance: 3, people: 1 })).toBe(
    "Reads data in Finance. Reads People",
  );
});

it("names what gives each right, and leaves out what every viewer opens", () => {
  expect(lines()).toEqual([
    ["Reads", "All open data", "Viewer, Everyone at example.test"],
    ["Reads", "2 of 4 datasets in Finance", "Given to this person"],
    ["Hidden from them", "Salary", ""],
    ["Sets targets for", `Sales › Orders, ${LIMIT}`, "Given to this person"],
  ]);
});

it("names a domain that is open in full, and counts one open in part", () => {
  expect(lines({ restricted_domain_datasets: { finance: 2 } })).toContainEqual([
    "Reads",
    "Finance",
    "Given to this person",
  ]);
  // Two roles that each give a part are both named.
  const part = {
    datasets: 1,
    restricted_datasets: 1,
    restricted_domains: ["finance"],
    restricted_domain_datasets: { finance: 1 },
  };
  expect(
    lines({ roles: [{ ...finance, ...part }, role("auditor", part)] }),
  ).toContainEqual([
    "Reads",
    "2 of 4 datasets in Finance",
    "auditor and given to this person",
  ]);
});

it("counts the restricted datasets of no domain apart", () => {
  const bare = { restricted_datasets: 1, datasets: 1 };
  const said = lines({
    roles: [viewer, finance, role("auditor", bare)],
    together: { ...access({}).together, restricted_datasets: 3 },
    restricted_datasets: 4,
    restricted_domain_datasets: { finance: 2 },
  });
  expect(said).toContainEqual(["Reads", "Finance", "Given to this person"]);
  expect(said).toContainEqual([
    "Reads",
    "1 of 2 restricted datasets",
    "auditor",
  ]);
});

it("names the sign-in rule too when a rule of their own gives the same role", () => {
  const both = ["viewer", "finance_viewer"];
  const said = lines({
    restricted_domain_datasets: { finance: 2 },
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

it("names the attribute that a right comes with, and any role where no one of them matters", () => {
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
  expect(opens(all)).toBe("Their Market attribute, with any of their roles");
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
      restricted_domain_datasets: { finance: 2 },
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

it("names the assignment that gives the number that holds, and says when none does", () => {
  const limits = (over: Partial<PersonAccess>) =>
    lines(over).filter(([label]) => label === "At most");
  const own = rule({ roles: ["viewer"], attributes: { refund_limit: 1000 } });
  const leads = rule({
    email: null,
    idp_group: "leads",
    roles: ["viewer"],
    attributes: { refund_limit: 5000, markets: ["DK"] },
  });
  expect(
    limits({
      attributes: { refund_limit: 5000, markets: ["DK"] },
      assignments: [own, leads],
    }),
  ).toEqual([["At most", "Refund limit: 5000", "Group leads"]]);
  // The larger one is taken away.
  expect(
    limits({ attributes: { refund_limit: 1000 }, assignments: [own] }),
  ).toEqual([["At most", "Refund limit: 1000", "Given to this person"]]);
  expect(
    limits({
      attributes: { refund_limit: 0 },
      assignments: [{ ...own, attributes: { refund_limit: 0 } }],
    }),
  ).toEqual([["At most", "Refund limit: 0", "Given to this person"]]);
  // A number in one and a list in the other give no value, which is not no limit.
  expect(
    limits({
      attributes: {},
      assignments: [own, { ...leads, attributes: { refund_limit: ["DK"] } }],
    }),
  ).toEqual([
    [
      "At most",
      "Refund limit: no value, so refused where one is needed",
      "Given to this person and Group leads",
    ],
  ]);
  expect(limits({ attributes: {}, assignments: [] })).toEqual([]);
});

it("keeps a folder role's targets when another role reads the data, and says when none does", () => {
  const partners = role("partners_budget_owner", {
    source: "target_folder",
    scope: "partners",
    target_folders: ["partners"],
  });
  const both = {
    roles: [finance, partners],
    assignments: [rule({ roles: ["finance_viewer", "partners_budget_owner"] })],
    together: { ...access({}).together, target_folders: ["partners"] },
  };
  expect(extrasOf([finance, partners], [], { finance: 2 })).toBe(
    `Reads Finance. Sets targets for Partners, ${LIMIT}`,
  );
  expect(lines(both)).toContainEqual([
    "Sets targets for",
    `Partners, ${LIMIT}`,
    "Given to this person",
  ]);
  expect(lines(both).map(([label]) => label)).not.toContain("Also holds");
  const waits = lines({ ...both, unread_target_folders: ["partners"] });
  expect(waits).toContainEqual([
    "Sets targets for",
    `Partners, once they can read its data, ${LIMIT}`,
    "Given to this person",
  ]);
  expect(waits.map(([label]) => label)).not.toContain("Also holds");
});
