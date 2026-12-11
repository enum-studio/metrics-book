import { expect, it, vi } from "vitest";
import type { Page } from "../data";
import { preloadRenderers } from "./renderers";

const page = (...blocks: unknown[]) =>
  ({ sections: [{ blocks }] }) as unknown as Pick<Page, "sections">;

it.each([
  ["a trend", page({ trend: { metric: "m" } }), ["line"]],
  ["tiles with sparklines", page({ kpi_tiles: { sparkline: true } }), ["line"]],
  ["tiles without", page({ kpi_tiles: { metrics: [] } }), []],
  ["prose", page({ prose: { text: "x" } }), ["markdown"]],
  ["a metric card", page({ metric_card: { metric: "m" } }), ["markdown"]],
  ["a table", page({ table: { dataset: "d" } }), []],
  ["a project's own block", page({ custom: { block: "b" } }), ["custom"]],
  [
    "a trend the project draws",
    page({ trend: { metrics: ["m"], draw: "step_chart" } }),
    ["custom"],
  ],
  [
    "both, once each",
    page({ trend: {} }, { trend: {} }, { prose: {} }, { metric_card: {} }),
    ["line", "markdown"],
  ],
])("starts loading what %s draws with", (_, definition, wanted) => {
  const line = vi.fn(() => Promise.resolve({}));
  const markdown = vi.fn(() => Promise.resolve({}));
  const custom = vi.fn(() => Promise.resolve({}));
  preloadRenderers(definition, { line, markdown, custom });
  expect([
    ...(line.mock.calls.length ? ["line"] : []),
    ...(markdown.mock.calls.length ? ["markdown"] : []),
    ...(custom.mock.calls.length ? ["custom"] : []),
  ]).toEqual(wanted);
  expect(line.mock.calls.length).toBeLessThanOrEqual(1);
  expect(markdown.mock.calls.length).toBeLessThanOrEqual(1);
  expect(custom.mock.calls.length).toBeLessThanOrEqual(1);
});

it("leaves a failed preload to the block that draws", async () => {
  const failed = Promise.reject(new Error("offline"));
  preloadRenderers(page({ trend: {} }), {
    line: () => failed,
    markdown: () => Promise.resolve({}),
    custom: () => Promise.resolve({}),
  });
  await expect(failed).rejects.toThrow("offline");
});

it("leaves a definition it cannot read to the page", () => {
  expect(() => {
    preloadRenderers({} as Pick<Page, "sections">);
  }).not.toThrow();
});
