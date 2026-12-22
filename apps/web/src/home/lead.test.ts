import { expect, it } from "vitest";
import type { TeamHome } from "../api/curation";
import { standardLead } from "./lead";

const metric = (name: string) => ({ dataset: "sales", name, tier: null });
const visible = [
  metric("net_sales"),
  metric("gross_profit"),
  metric("number_of_orders"),
];
const named = (name: string) => ({ dataset: "sales", metric: name });
const shell = {
  home: { metrics: [named("number_of_orders")] },
  home_teams: [
    { team: "marketing", metrics: [named("net_sales")], member: false },
    { team: "sales", metrics: [named("gross_profit")], member: false },
  ],
};

const team = (role: string, ...names: string[]): TeamHome => ({
  role,
  heading: null,
  declared: true,
  revision: "1",
  items: [],
  item_count: names.length,
  key_numbers: names.map(named),
});

const lead = (sections: readonly TeamHome[], selected: string) => {
  const { leads, team } = standardLead(visible, shell, sections, selected);
  return [team, ...leads.map(({ name }) => name)];
};

it("leads with the picked team's numbers, else its first team's", () => {
  const sections = [
    team("finance", "net_sales"),
    team("marketing", "gross_profit"),
  ];
  expect(lead(sections, "marketing")).toEqual(["marketing", "gross_profit"]);
  expect(lead(sections, "")).toEqual(["finance", "net_sales"]);
});

it("leads with the project's where that team has none, not another team's", () => {
  const sections = [team("finance"), team("marketing", "gross_profit")];
  expect(lead(sections, "")).toEqual([undefined, "number_of_orders"]);
});

it("never leads with a team the project no longer declares, picked or first", () => {
  const sections = [
    { ...team("gone", "net_sales"), declared: false },
    team("finance", "gross_profit"),
  ];
  expect(lead(sections, "")).toEqual(["finance", "gross_profit"]);
  expect(lead(sections, "gone")).toEqual([undefined, "number_of_orders"]);
});

it("leads with the team's list in shell.yml where nobody curated its home", () => {
  expect(lead([], "marketing")).toEqual(["marketing", "net_sales"]);
  expect(lead([team("marketing")], "marketing")).toEqual([
    "marketing",
    "net_sales",
  ]);
  expect(lead([], "finance")).toEqual([undefined, "number_of_orders"]);
  expect(lead([], "")).toEqual([undefined, "number_of_orders"]);
});

it("leads with the list of the person's first team when none is picked", () => {
  const theirs = {
    ...shell,
    home_teams: shell.home_teams.map((each) => ({
      ...each,
      member: each.team === "sales",
    })),
  };
  const { leads, team: whose } = standardLead(visible, theirs, [], "");
  expect([whose, ...leads.map(({ name }) => name)]).toEqual([
    "sales",
    "gross_profit",
  ]);
});

it("leads with a curated team home before the team's list in shell.yml", () => {
  const sections = [team("marketing", "gross_profit")];
  expect(lead(sections, "marketing")).toEqual(["marketing", "gross_profit"]);
});

it("leads with the project's where none of the team's listed numbers is visible", () => {
  const { leads, team: whose } = standardLead(
    visible,
    {
      ...shell,
      home_teams: [
        { team: "marketing", metrics: [named("gone")], member: true },
      ],
    },
    [],
    "marketing",
  );
  expect([whose, ...leads.map(({ name }) => name)]).toEqual([
    undefined,
    "number_of_orders",
  ]);
});

it("takes the person's first team in the project's order, then its own list, never another team's", () => {
  const groups = (...teams: string[]) =>
    teams.map((name) => ({ name, teams: [name], pages: [] }));
  const lead = (
    sections: readonly TeamHome[],
    lists: { team: string; metrics: { dataset: string; metric: string }[] }[],
    order: string[],
  ) => {
    const { leads, team: whose } = standardLead(
      visible,
      {
        groups: groups(...order),
        home: shell.home,
        home_teams: lists.map((each) => ({ ...each, member: true })),
      },
      sections,
      "",
    );
    return [whose, ...leads.map(({ name }) => name)];
  };
  // Marketing comes first and its curated home holds no number: the
  // project's lead, not sales's curated or listed ones.
  expect(
    lead(
      [team("marketing"), team("sales", "net_sales")],
      [{ team: "sales", metrics: [named("gross_profit")] }],
      ["marketing", "sales"],
    ),
  ).toEqual([undefined, "number_of_orders"]);
  // Leadership comes first in shell.yml and has only a list there.
  expect(
    lead(
      [team("partnerships", "net_sales")],
      [{ team: "leadership", metrics: [named("gross_profit")] }],
      ["leadership", "partnerships"],
    ),
  ).toEqual(["leadership", "gross_profit"]);
});
