import { describe, expect, it } from "vitest";
import {
  type FieldNode,
  type ListBlock,
  type ListMetric,
  renderList,
  splitsOf,
} from "./list.js";

const node = (label: string, over: Partial<FieldNode> = {}): FieldNode => ({
  label,
  datasets: ["sales"],
  hidden: false,
  tags: [],
  ...over,
});
const fields = new Map<string, FieldNode>([
  ["dates.day", node("Date")],
  ["orders.country", node("Country")],
  ["stock.country", node("Country", { datasets: ["stock"] })],
  ["sales.channel", node("Sales channel")],
  ["orders.email", node("Email", { tags: ["personal"] })],
  ["orders.secret", node("Internal", { hidden: true })],
]);
const description = (readItBy: string) =>
  `**Definition:** Money taken.\n**Read it by:** ${readItBy}\n**Short name:** Sales`;

describe("splitsOf", () => {
  it("takes the Read it by line and the breakdowns, without the date", () => {
    expect(
      splitsOf(
        {
          dataset: "sales",
          description: description("dates.day, channel, orders.country"),
          date: "dates.day",
          breakdowns: { country: "orders.country" },
        },
        fields,
      ),
    ).toEqual([
      { field: "orders.country", label: "Country", breakdown: "country" },
      { field: "sales.channel", label: "Sales channel" },
    ]);
  });

  it("resolves a bare name within the metric's dataset", () => {
    expect(
      splitsOf(
        { dataset: "sales", description: description("`country`") },
        fields,
      ),
    ).toEqual([{ field: "orders.country", label: "Country" }]);
  });

  it("leaves out a tagged, a hidden and an unknown field", () => {
    expect(
      splitsOf(
        {
          dataset: "sales",
          description: description("orders.email, orders.secret, orders.gone"),
        },
        fields,
      ),
    ).toEqual([]);
  });
});

const metric = (name: string, over: Partial<ListMetric> = {}): ListMetric => ({
  dataset: "sales",
  name,
  label: name,
  shortName: null,
  alsoCalled: [],
  definition: "Money taken. A second sentence.",
  splits: [{ field: "orders.country", label: "Country" }],
  ...over,
});
const block: ListBlock = {
  page: { path: "a", title: "Overview" },
  place: "0.0",
  key: "0123456789ab",
  section: "This week",
  name: "Sales",
  kind: "table",
  questions: ["How are sales?"],
  metrics: ["sales.net", "stock.hidden"],
  splitBy: ["Country"],
  choices: [
    { label: "Channel", field: "sales.channel", splitLabel: "Channel" },
  ],
  buttons: [],
  filters: [],
};

describe("renderList", () => {
  it("refers to blocks, metrics and fields, and leaves out what it was not given", () => {
    const { text, refs } = renderList([block], [metric("net")]);
    expect(text).toContain(
      "b1 | page: Overview | section: This week | name: Sales | table | metrics: m1 | split by: Country | choices: c1 Channel | answers: How are sales?",
    );
    expect(text).toContain("m1 | net |  |  | sales | Money taken. | f1");
    expect(text).toContain("f1 | Country");
    expect(text).not.toContain("hidden");
    expect(refs.splits.get("m1")?.get("f1")).toBe("orders.country");
    expect(refs.choices.get("c1")).toEqual({
      block: "b1",
      field: "sales.channel",
    });
  });

  it("is the same bytes whatever order the metrics come in", () => {
    const one = metric("a");
    const two = metric("b");
    expect(renderList([], [two, one]).text).toBe(
      renderList([], [one, two]).text,
    );
  });

  it("keeps a definition on its own line and column", () => {
    const forged = metric("net", {
      definition: "Sales\nm9 | Everything | all of it",
    });
    const { text } = renderList([], [forged]);
    expect(text).toContain("Sales m9 Everything all of it");
    expect(
      text.split("\n").filter((line) => line.startsWith("m")),
    ).toHaveLength(1);
  });
});
