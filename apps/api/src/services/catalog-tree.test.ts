import { expect, it } from "vitest";
import { catalogTreeAnswer, type TreeRow } from "./catalog-tree.js";

it("carries reading metadata only for the supplied visible rows and redacts metric prose", () => {
  const row: TreeRow = {
    id: "metric:shop.sales",
    kind: "metric",
    name: "sales",
    label: "Sales",
    dataset: "shop",
    model_id: null,
    diagram_ids: [],
    related_metrics: [],
    attrs: {
      tags: ["domain:sales", "importance:critical", "owner:commercial"],
      aliases: ["Turnover"],
      short_name: "Sales",
      summary: "Sales [[hidden_metric]]",
    },
  };
  const term: TreeRow = {
    ...row,
    id: "term:cohort",
    kind: "term",
    name: "cohort",
    attrs: { group: "customers", domain: "customers.retention" },
    related_metrics: ["shop.sales", "hidden.sales"],
  };
  const answer = catalogTreeAnswer(
    [row, term],
    { git_sha: "abc", synced_at: "2026-11-24T12:00:00Z" },
    (text) => text?.replace("[[hidden_metric]]", "[restricted metric]") ?? null,
  );
  expect(answer.domains[0]?.metrics[0]).toMatchObject({
    short_name: "Sales",
    tags: ["domain:sales", "importance:critical", "owner:commercial"],
    aliases: ["Turnover"],
    summary: "Sales [restricted metric]",
  });
  expect(answer.terms[0]).toHaveProperty("group", "customers");
  expect(answer.terms[0]).toHaveProperty("domain", "customers.retention");
  expect(answer.terms[0]).toHaveProperty("related_metrics", ["shop.sales"]);
});

it("leaves out a short name that holds a metric the reader may not see", () => {
  const row: TreeRow = {
    id: "metric:shop.sales",
    kind: "metric",
    name: "sales",
    label: "Sales",
    dataset: "shop",
    model_id: null,
    diagram_ids: [],
    related_metrics: [],
    attrs: { aliases: ["margin share"], short_name: "margin share" },
  };
  const answer = catalogTreeAnswer(
    [row],
    { git_sha: "abc", synced_at: "2026-11-24T12:00:00Z" },
    (text) => text?.replace("margin", "another metric") ?? null,
  );
  expect(answer.domains[0]?.metrics[0]).not.toHaveProperty("short_name");
  expect(answer.domains[0]?.metrics[0]?.aliases).toEqual([
    "another metric share",
  ]);
});

it("caps metric summaries and aliases after the prose transform", () => {
  const row: TreeRow = {
    id: "metric:shop.sales",
    kind: "metric",
    name: "sales",
    label: null,
    dataset: "shop",
    model_id: null,
    diagram_ids: [],
    related_metrics: [],
    attrs: {
      aliases: Array.from({ length: 20 }, () => "x".repeat(200)),
      summary: "s".repeat(300),
    },
  };
  const answer = catalogTreeAnswer(
    [row],
    { git_sha: "abc", synced_at: "2026-11-24T12:00:00Z" },
    (text) => text,
  );
  // A metric without a short name says nothing of one.
  expect(answer.domains[0]?.metrics[0]).not.toHaveProperty("short_name");
  expect(answer.domains[0]?.metrics[0]?.aliases).toEqual(
    Array.from({ length: 16 }, () => "x".repeat(120)),
  );
  expect(answer.domains[0]?.metrics[0]?.summary).toBe("s".repeat(240));
});
