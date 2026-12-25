import { expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { ReportCatalog } from "../access/report-catalog.js";
import { createPageExports } from "./page-exports.js";
import { createTargetResolver, targetKey } from "./pins.js";
import { queryLink } from "./query.js";
import { DEFAULT_UI, type Ui } from "./ui.js";

/** Every link, in each state a section and its template can be in. */
const ON = DEFAULT_UI;
const OFF: Ui = {
  enabled: true,
  sections: { off: ["catalog", "reports", "pages"] },
  links: {
    dataset: "https://app.example.com/data/{name}",
    report: null,
    // A template with no kind's placeholders is refused: no link, not a wrong one.
    page: "https://app.example.com/pages",
  },
};

const person = { kind: "person", id: "person-1" } as unknown as Principal;
const allow = {
  authorize: (_: Principal, __: string, resources: unknown[]) =>
    Promise.resolve(resources.map(() => true)),
} as unknown as Authorizer;

function resolver(ui: Ui) {
  return createTargetResolver({
    pool: {} as never,
    authorizer: allow,
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve({}),
    },
    reports: new Map([
      [
        "finance/pnl.html",
        { path: "finance/pnl.html", label: "P&L", audience: [], datasets: [] },
      ],
    ]) as unknown as ReportCatalog,
    linkPages: () =>
      Promise.resolve([{ path: "sales/overview", title: "Overview" }]),
    ui,
  });
}
const items = [
  { kind: "dataset", target: "sales" },
  { kind: "report", target: "finance/pnl.html" },
  { kind: "page", target: "sales/overview" },
] as const;

it("resolves a pin to our screen while its section is served", async () => {
  const found = await resolver(ON)(person, items);
  expect(found.get(targetKey("dataset", "sales"))).toMatchObject({
    href: "/catalog/datasets/sales",
    link_target: { kind: "dataset", key: { name: "sales" } },
  });
  expect(found.get(targetKey("report", "finance/pnl.html"))?.href).toBe(
    "/reports/finance/pnl.html",
  );
  expect(found.get(targetKey("page", "sales/overview"))?.href).toBe(
    "/pages/sales/overview",
  );
});

it("resolves a pin to the template or to no link while its section is off", async () => {
  const found = await resolver(OFF)(person, items);
  expect(found.get(targetKey("dataset", "sales"))).toMatchObject({
    href: "https://app.example.com/data/sales",
    link_target: { kind: "dataset", key: { name: "sales" } },
    state: "ok",
  });
  expect(found.get(targetKey("report", "finance/pnl.html"))).toMatchObject({
    href: null,
    link_target: { kind: "report", key: { path: "finance/pnl.html" } },
    label: "P&L",
  });
  expect(found.get(targetKey("page", "sales/overview"))?.href).toBeNull();
});

it("links a query to our dataset page with the query, or to the template alone", () => {
  const base = new URL("https://mb.example/base");
  expect(queryLink(ON, base, "sales", "net_sales by month")).toBe(
    "https://mb.example/catalog/datasets/sales?aql=net_sales%20by%20month",
  );
  expect(queryLink(OFF, base, "sales", "net_sales by month")).toBe(
    "https://app.example.com/data/sales",
  );
  expect(
    queryLink({ ...OFF, links: { dataset: null } }, base, "sales", "x"),
  ).toBeNull();
});

it("lists pages with our path or the template, and their target", async () => {
  const shell = {
    groups: [
      {
        pages: [
          {
            path: "sales/overview",
            title: "Overview",
            subpages: [
              { path: "sales/overview/by market", title: "By market" },
            ],
          },
          { path: "sales/[partner]", title: "Partner", subpages: [] },
        ],
      },
    ],
  };
  const PARAMETER = {
    name: "partner",
    dimension: "partners.partner",
    choices: { dataset: "sales", label: "partners.partner_name" },
  };
  const list = (ui: Ui) =>
    createPageExports({
      gitSha: "abc",
      ui,
      datasets: { names: () => [] } as never,
      authorizer: allow,
      audit: {} as never,
      pageMarkdown: {} as never,
      pageService: {
        getShell: () => Promise.resolve(shell),
        appVersion: () => Promise.resolve(undefined),
        neededFiltersOf: () => [],
        pickOneFiltersOf: () => [],
        purposeOf: () => null,
        entityOf: (path: string) =>
          path === "sales/[partner]" ? PARAMETER : null,
      } as never,
    }).list(person);
  expect((await list(ON)).pages).toEqual([
    {
      path: "sales/overview",
      title: "Overview",
      parent: null,
      link: "/pages/sales/overview",
      link_target: { kind: "page", key: { path: "sales/overview" } },
    },
    {
      path: "sales/overview/by market",
      title: "By market",
      parent: "sales/overview",
      link: "/pages/sales/overview/by%20market",
      link_target: { kind: "page", key: { path: "sales/overview/by market" } },
    },
    {
      path: "sales/[partner]",
      title: "Partner",
      parent: null,
      // Where an agent finds the keys to read this page for.
      parameter: PARAMETER,
      link: "/pages/sales/%5Bpartner%5D",
      link_target: { kind: "page", key: { path: "sales/[partner]" } },
    },
  ]);
  const off = await list({
    ...OFF,
    links: { page: "https://app.example.com/p/{path}" },
  });
  expect(off.pages.map((page) => page.link)).toEqual([
    "https://app.example.com/p/sales/overview",
    "https://app.example.com/p/sales/overview/by%20market",
    "https://app.example.com/p/sales/%5Bpartner%5D",
  ]);
  expect((await list(OFF)).pages.map((page) => page.link)).toEqual([
    null,
    null,
    null,
  ]);
});
