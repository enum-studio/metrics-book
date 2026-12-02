import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { ZodError } from "zod";
import { loadReportCatalog } from "./report-catalog.js";

const state = resolve("../../.metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "report-catalog-"));
mkdirSync(join(root, "catalog"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const report = {
  path: "sales/flash.html",
  label: "Sales",
  description: "Sales today. By channel.",
  icon: "chart-line",
  tags: ["sales"],
  endorsed: true,
  og_image: "https://example.com/sales.png",
  audience: ["viewer"],
  owner: "data@example.com",
  template: null,
  datasets: ["sales"],
  metrics: ["sales.total_sales"],
};
const write = (document: unknown) => {
  writeFileSync(join(root, "catalog/reports.json"), JSON.stringify(document));
};

it("reads only the baked snapshot, once", () => {
  write({ reports: [report] });
  const catalog = loadReportCatalog(root);
  write({ reports: [] });
  expect([...catalog.values()]).toEqual([report]);
  expect(catalog.get("missing.html")).toBeUndefined();
  expect(loadReportCatalog(root).size).toBe(0);
});

it("refuses a missing file and invalid JSON", () => {
  rmSync(join(root, "catalog/reports.json"), { force: true });
  expect(() => loadReportCatalog(root)).toThrow(/catalog\/reports.json/);
  writeFileSync(join(root, "catalog/reports.json"), "{");
  expect(() => loadReportCatalog(root)).toThrow(/catalog\/reports.json/);
});

it.each([
  null,
  [],
  {},
  { reports: [null] },
  { reports: [report, report] },
  ...[
    "icon",
    "tags",
    "endorsed",
    "og_image",
    "audience",
    "owner",
    "template",
    "metrics",
    "datasets",
    "description",
    "label",
    "path",
  ].map((key) => ({
    reports: [
      Object.fromEntries(
        Object.entries(report).filter(([name]) => name !== key),
      ),
    ],
  })),
  ...[
    { icon: 7 },
    { icon: "Chart_Up" },
    { tags: "sales" },
    { tags: [7] },
    { endorsed: "true" },
    { og_image: 7 },
    { audience: "viewer" },
    { owner: null },
    { datasets: [2] },
    { metrics: ["other.total_sales"] },
    { extra: true },
  ].map((patch) => ({ reports: [{ ...report, ...patch }] })),
  ...[
    "../flash.html",
    "sales/../flash.html",
    "sales\\flash.html",
    "a\0.html",
    "/flash.html",
    "sales//flash.html",
    "./flash.html",
    "flash",
  ].map((path) => ({ reports: [{ ...report, path }] })),
])("refuses malformed snapshot %j", (document) => {
  write(document);
  expect(() => loadReportCatalog(root)).toThrow(/catalog\/reports.json/);
});

it("accepts reports without an icon or image and with no tags or endorsement", () => {
  const plain = {
    ...report,
    icon: null,
    og_image: null,
    tags: [],
    endorsed: false,
  };
  write({ reports: [plain] });
  expect(loadReportCatalog(root).get(report.path)).toEqual(plain);
});

it.each([
  "javascript:alert(1)",
  "data:image/png;base64,AA==",
  "http://example.com/a.png",
  "//example.com/a.png",
  "/a.png",
  "",
  "https:",
  "https://[invalid",
])("refuses a non-HTTPS report image %j", (og_image) => {
  write({ reports: [{ ...report, og_image }] });
  expect.assertions(1);
  try {
    loadReportCatalog(root);
  } catch (error) {
    if (!(error instanceof Error) || !(error.cause instanceof ZodError))
      throw error;
    expect(error.cause.issues.map(({ path }) => path)).toContainEqual([
      "reports",
      0,
      "og_image",
    ]);
  }
});
