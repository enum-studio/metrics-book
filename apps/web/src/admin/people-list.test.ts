import { expect, it } from "vitest";
import type { Assignment, AccessRoles } from "./access";
import type { Person } from "./data";
import { entriesOf } from "./people-list";
import { meaningOf } from "./roles";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const rule = (over: Partial<Assignment>): Assignment => ({
  id: "00000000-0000-4000-8000-000000000001",
  email: "ann@example.com",
  domain: null,
  idp_group: null,
  provider: "google",
  roles: ["viewer"],
  attributes: {},
  state: "active",
  revision: "1",
  created_by: "dev",
  accepted_at: null,
  revoked_at: null,
  created_at: "2026-11-01T00:00:00Z",
  expires_at: null,
  ...over,
});
const person = (over: Partial<Person>): Person => ({
  id: "ann",
  email: "ann@example.com",
  title: null,
  verified: true,
  suspended: false,
  impersonate: "allowed",
  roles: [],
  rules: [],
  rule_matches: [],
  assignments: [],
  decision: "allow",
  access_now: "deny",
  last_sign_in: "2026-11-02T00:00:00Z",
  ...over,
});
const invited = rule({ state: "pending", expires_at: "2099-01-01T00:00:00Z" });
const late = rule({ state: "pending", expires_at: "2026-11-30T00:00:00Z" });

it.each([
  ["suspended", person({ suspended: true, access_now: "allow" }), [rule({})]],
  ["active", person({ access_now: "allow" }), [late]],
  ["invited", person({}), [invited]],
  ["not_met", person({}), [rule({})]],
  ["not_signed_in", undefined, [rule({})]],
  ["invitation_expired", undefined, [late]],
  ["no_access", person({}), []],
  ["refused", person({ id: null }), []],
  // A removed rule gives nothing and is no reason to list anyone.
  ["no_access", person({}), [rule({ state: "revoked" })]],
] as const)("calls a person %s", (status, who, rules) => {
  expect(
    entriesOf(who === undefined ? [] : [who], rules, { now: NOW }),
  ).toMatchObject([{ status }]);
});

it("claims nothing about an address past the last person read", () => {
  for (const given of [rule({}), invited, late])
    expect(entriesOf([], [given], { now: NOW, complete: false })).toMatchObject(
      [{ status: "unread" }],
    );
});

it("shows what an open invitation adds to the roles a person holds", () => {
  const who = person({ access_now: "allow", roles: ["viewer"] });
  const offer = { ...invited, roles: ["viewer", "ops_reader"] };
  expect(entriesOf([who], [offer], { now: NOW })).toMatchObject([
    { roles: ["viewer"], offered: ["ops_reader"] },
  ]);
  expect(
    entriesOf([who], [{ ...late, roles: ["ops_reader"] }], { now: NOW }),
  ).toMatchObject([{ offered: [] }]);
});

it("folds an address as the database does, ASCII letters only", () => {
  const who = person({ access_now: "allow" });
  expect(
    entriesOf([who], [rule({ email: "ANN@Example.com" })], { now: NOW }),
  ).toHaveLength(1);
  // The Kelvin sign lowercases to k in JavaScript, and is another address.
  expect(
    entriesOf(
      [person({ email: "k@example.com" })],
      [rule({ email: "\u212a@example.com" })],
      { now: NOW },
    ),
  ).toHaveLength(2);
});

type Role = AccessRoles["roles"][number];
const NOTHING: Role = {
  role: "special",
  team: false,
  heading: null,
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
  source: "project",
  scope: null,
  people: 0,
  invited: 0,
  service_accounts: 0,
};
const meaning = (over: Partial<Role>) => {
  const role = { ...NOTHING, ...over };
  return meaningOf(role, {
    datasets: 6,
    restricted_datasets: 2,
    restricted_domain_datasets: { finance: 1, people: 3 },
    truncated: false,
    roles: [role, NOTHING],
  });
};

it.each<[Partial<Role>, string | undefined]>([
  [{ datasets: 4 }, "Reads all open data."],
  [{ datasets: 2 }, "Reads 2 open datasets."],
  [{ datasets: 6, restricted_datasets: 2 }, "Reads all data."],
  [
    {
      datasets: 5,
      restricted_datasets: 1,
      restricted_domains: ["finance"],
      restricted_domain_datasets: { finance: 1 },
    },
    "Reads all open data and Finance data.",
  ],
  // A domain open in part is counted, and so is a dataset of no domain.
  [
    {
      datasets: 7,
      restricted_datasets: 3,
      restricted_domains: ["finance", "people"],
      restricted_domain_datasets: { finance: 1, people: 1 },
    },
    "Reads all open data, Finance data, 1 of 3 datasets in People and 1 restricted dataset.",
  ],
  // A restricted dataset with no domain has no name, and is still said.
  [
    { datasets: 5, restricted_datasets: 1 },
    "Reads all open data and 1 restricted dataset.",
  ],
  [{ datasets: 1, restricted_datasets: 1 }, "Reads 1 restricted dataset."],
  [{ datasets: 1 }, "Reads 1 open dataset."],
  // Short of every action, an admin's are named one by one.
  [
    {
      datasets: 6,
      restricted_datasets: 2,
      admin_actions: ["manage_access"],
      ops_actions: ["read", "rollback"],
    },
    "Decides who has access. Reads all data. Sees runs and system health and rolls builds back.",
  ],
  [{ pages: ["Profit"], reports: ["Board"] }, "Opens Profit and Board."],
  [
    { actions: ["send_orders"], record_types: ["budget"] },
    "Runs Send orders. Writes Budget.",
  ],
  [{ policy_tags: ["pii"] }, "Sees hidden values tagged Pii."],
  [{}, "No data, page or action names it. A policy may."],
  [{ team: true }, undefined],
  // A team that opens something says so, like any role.
  [{ team: true, admin_actions: ["manage_access"] }, "Decides who has access."],
])("says what a role opens: %o", (role, text) => {
  expect(meaning(role)).toBe(text);
});
