import { expect, it } from "vitest";
import { exportReadPath } from "./page-export-path.js";

it("narrows the preview read allowlist to its page and declared datasets", () => {
  const allowed = (method: string, path: string) =>
    exportReadPath(
      method,
      path,
      "sales/overview",
      ["sales"],
      ["sales.revenue"],
    );
  expect(allowed("GET", "/api/v1/pages/sales/overview")).toBe(true);
  expect(allowed("GET", "/api/v1/pages/finance/overview")).toBe(false);
  expect(allowed("GET", "/api/v1/datasets/sales")).toBe(true);
  expect(allowed("GET", "/api/v1/datasets/finance")).toBe(false);
  expect(allowed("POST", "/api/v1/query")).toBe(true);
  expect(allowed("GET", "/report-preview-frame")).toBe(true);
  expect(allowed("GET", "/api/v1/metrics/sales.revenue/owners")).toBe(true);
  expect(allowed("GET", "/api/v1/metrics/sales.orders/owners")).toBe(false);
  expect(
    exportReadPath(
      "GET",
      "/api/v1/metrics/sales.revenue/owners",
      "sales/overview",
      ["sales"],
    ),
  ).toBe(false);
  expect(allowed("GET", "/api/v1/metrics/finance.profit/owners")).toBe(false);
  expect(allowed("PUT", "/api/v1/metrics/sales.revenue/owners")).toBe(false);
  expect(allowed("GET", "/api/v1/me")).toBe(false);
  expect(allowed("GET", "/report-preview")).toBe(false);
  expect(
    allowed(
      "GET",
      "/api/v1/query-results/00000000-0000-4000-8000-000000000000",
    ),
  ).toBe(true);
  expect(
    allowed(
      "GET",
      "/api/v1/query-results/00000000-0000-4000-8000-000000000000.csv",
    ),
  ).toBe(false);
  for (const path of [
    "/pages/sales/overview",
    "/api/auth/get-session",
    "/api/v1/actions/send/run",
    "/api/v1/records/note",
    "/api/v1/pages/sales/overview/export",
    "/api/mcp",
    "/report-preview",
    "/api/v1/query-results/00000000-0000-0000-0000-000000000000.csv",
  ])
    expect(allowed("POST", path)).toBe(false);
  expect(allowed("GET", "/page-preview/assets/../secret.js")).toBe(false);
});

it("admits the bridge and drivers of exactly the metrics the export's blocks explain", () => {
  const read = (method: string, path: string, explained: string[]) =>
    exportReadPath(method, path, "guides/how", ["sales"], [], explained);
  const own = ["sales.revenue/bridge", "sales.orders/drivers"];
  expect(read("GET", "/api/v1/metrics/sales/revenue/bridge", own)).toBe(true);
  expect(read("GET", "/api/v1/metrics/sales/orders/drivers", own)).toBe(true);
  for (const path of [
    // The other route of the same metric, and another metric of the dataset.
    "/api/v1/metrics/sales/revenue/drivers",
    "/api/v1/metrics/sales/margin/bridge",
    "/api/v1/metrics/sales/revenue/bridge/",
    "/api/v1/metrics/sales/revenue/rows",
    "/api/v1/metrics/sales/../finance/revenue/bridge",
  ])
    expect(read("GET", path, own)).toBe(false);
  expect(read("POST", "/api/v1/metrics/sales/revenue/bridge", own)).toBe(false);
  expect(read("GET", "/api/v1/metrics/sales/revenue/bridge", [])).toBe(false);
  // A metric the scope names in a dataset the export does not hold stays shut.
  expect(
    read("GET", "/api/v1/metrics/finance/profit/bridge", [
      "finance.profit/bridge",
    ]),
  ).toBe(false);
});

it("admits the metric: id spelling of a metric read for in-scope datasets only", () => {
  const read = (method: string, path: string) =>
    exportReadPath(method, path, "guides/how", ["sales"], ["sales.revenue"]);
  expect(read("GET", "/api/v1/metrics/sales.revenue")).toBe(true);
  expect(read("GET", "/api/v1/metrics/metric:sales.revenue")).toBe(true);
  expect(read("GET", "/api/v1/metrics/metric:finance.profit")).toBe(false);
  expect(read("POST", "/api/v1/metrics/metric:sales.revenue")).toBe(false);
  for (const path of [
    "/api/v1/metrics/metric:sales.revenue/owners",
    "/api/v1/metrics/metric:sales.revenue/values",
    "/api/v1/metrics/metric:metric:sales.revenue",
    "/api/v1/metrics/metric:sales",
    "/api/v1/metrics/dataset:sales",
    "/api/v1/metrics/term:sales.revenue",
    "/api/v1/metrics/template:sales.revenue",
    "/api/v1/metrics/metric:sales.revenue/../me",
    "/api/v1/metrics/metric:sales.revenue%2Fowners",
    "/api/v1/metrics/metric%3Asales.revenue",
    "/api/v1/metrics/metric%253Asales.revenue",
    "/api/v1/datasets/metric:sales.revenue",
    "/api/v1/metrics/metric:sales/../finance.profit",
  ])
    expect(read("GET", path)).toBe(false);
});

it("admits the project font formats for read-only page rendering", () => {
  for (const suffix of ["woff2", "woff", "ttf", "otf"]) {
    const path = `/brand/fonts/acme-regular.${suffix}`;
    expect(exportReadPath("GET", path, "sales", [])).toBe(true);
    expect(exportReadPath("POST", path, "sales", [])).toBe(false);
  }
  expect(
    exportReadPath("GET", "/brand/fonts/acme-regular.svg", "sales", []),
  ).toBe(false);
});

it("admits the project's stylesheet for a printed page, read only", () => {
  expect(exportReadPath("GET", "/brand/project.css", "sales", [])).toBe(true);
  expect(exportReadPath("POST", "/brand/project.css", "sales", [])).toBe(false);
  expect(exportReadPath("GET", "/brand/styles.css", "sales", [])).toBe(false);
});

it("admits the project's logo for a printed masthead, and no other brand image", () => {
  for (const name of [
    "logo.svg",
    "logo.png",
    "logo-dark.svg",
    "logo-dark.png",
  ]) {
    expect(exportReadPath("GET", `/brand/${name}`, "sales", [])).toBe(true);
    expect(exportReadPath("POST", `/brand/${name}`, "sales", [])).toBe(false);
  }
  for (const path of [
    "/brand/mark.svg",
    "/brand/social.png",
    "/brand/sign-in.jpg",
    "/brand/logo.gif",
    "/brand/Logo.svg",
    "/brand/logo.svg/extra",
    "/brand/../logo.svg",
    "/brand/logo-light.svg",
  ])
    expect(exportReadPath("GET", path, "sales", [])).toBe(false);
});

it("admits the export's own page read and no other", () => {
  const allowed = (method: string, path: string) =>
    exportReadPath(method, path, "sales/overview", ["sales"]);
  expect(allowed("POST", "/api/v1/pages/sales/overview/read")).toBe(true);
  // Another page, a different method, and a path with a suffix.
  for (const [method, path] of [
    ["POST", "/api/v1/pages/finance/overview/read"],
    ["POST", "/api/v1/pages/sales/read"],
    ["POST", "/api/v1/pages/sales/overview/other/read"],
    ["POST", "/api/v1/pages/sales/overview/read/plan"],
    ["POST", "/api/v1/pages/sales/overview/read/"],
    ["POST", "/api/v1/pages/sales/overview/reads"],
    ["POST", "/api/v1/pages/sales/overview/export"],
    ["GET", "/api/v1/pages/sales/overview/read"],
    ["PUT", "/api/v1/pages/sales/overview/read"],
    ["DELETE", "/api/v1/pages/sales/overview/read"],
    ["HEAD", "/api/v1/pages/sales/overview/read"],
  ] as const)
    expect(allowed(method, path)).toBe(false);
  // Encoded and traversal spellings of the same read: the guard sees the
  // path decoded once, so an encoded slash stays encoded and matches nothing.
  for (const path of [
    "/api/v1/pages/sales%2Foverview/read",
    "/api/v1/pages/sales%252Foverview/read",
    "/api/v1/pages/sales/overview%2Fread",
    "/api/v1/pages/finance/../sales/overview/read",
    "/api/v1/pages/sales/overview/../overview/read",
    "/api/v1/pages/sales/./overview/read",
    "/api/v1/pages/sales//overview/read",
    "/api/v1/pages/sales\\overview/read",
    "/api/v1/pages/sales/overview/read\u0000",
    "/api/v1/pages/SALES/overview/read",
  ])
    expect(allowed("POST", path)).toBe(false);
});
