// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { pageQuery, shellQuery, type Shell } from "../../data";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { tableQuery } from "./data";

const INPUTS = {
  rows: "partners.partner",
  columns: [{ metric: "sales", dataset: "shop" }],
  open: { app: "purchasing", name: "partner" },
};
const ANSWER = {
  rows: [
    { "partners.partner": "north wind/7", sales: 30 },
    { "partners.partner": "", sales: 10 },
  ],
  key: "partners.partner",
  types: {},
  data: { columns: [], rows: [] },
  formats: {},
  csv: "/api/v1/query-results/result.csv",
  capped: false,
};
const APP: NonNullable<Shell["apps"]>[number] = {
  name: "purchasing",
  label: "Purchasing",
  origin: "https://purchasing.example.com",
  version: "v1",
  screens: [],
  permissions: ["see_orders"],
  labels: {},
  actions: [],
  reads: [],
  records: [],
  pages: [],
  opens: {
    partner: {
      path: "/partners/{key}",
      permission: "see_orders",
      entity: "partners.partner",
    },
  },
};

afterEach(close);

const show = (
  app: Partial<NonNullable<Shell["apps"]>[number]> | null = {},
  answer: typeof ANSWER & { masked?: string[] } = ANSWER,
) => {
  const shell: Shell = {
    ...SHELL,
    apps: app === null ? [] : [{ ...APP, ...app }],
  };
  return openAt("/pages/sales/overview", (client) => {
    client.setQueryData(shellQuery.queryKey, shell);
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ table: INPUTS }] }],
    });
    client.setQueryData(
      tableQuery(
        INPUTS,
        pageFilters(
          shell.filters,
          {},
          { today: TODAY, weekStarts: "monday", shown: PAGE.filters },
        ),
        null,
        undefined,
        "person:viewer",
      ).queryKey,
      answer,
    );
  });
};

const rows = () =>
  document.querySelectorAll("[data-block=table] tbody tr.data-row");
const links = () =>
  [
    ...document.querySelectorAll<HTMLAnchorElement>(
      "[data-block=table] tbody a.link",
    ),
  ].map((each) => each.getAttribute("href"));

it("links the row's key to the app's entry, and a row without a key nowhere", async () => {
  await show();
  expect(rows()).toHaveLength(2);
  expect(links()).toEqual(["/apps/purchasing/partners/north%20wind%2F7"]);
});

it.each([
  ["the person cannot open the app", null],
  ["the person holds another permission alone", { permissions: ["other"] }],
  [
    "the app is paused",
    { paused: { by: "Alex Example", at: "2026-11-02T13:05:00Z" } },
  ],
  ["the app's origin may not be drawn", { origin: "http://example.com" }],
])("draws no link while %s", async (_, app) => {
  await show(app);
  expect(rows()).toHaveLength(2);
  expect(links()).toEqual([]);
});

it("draws no link for a key that came masked", async () => {
  await show({}, { ...ANSWER, masked: ["partners.partner"] });
  expect(rows()).toHaveLength(2);
  expect(links()).toEqual([]);
});
