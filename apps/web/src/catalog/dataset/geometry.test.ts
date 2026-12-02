import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { datasetAnswer } from "../../../../api/src/services/catalog-shapes";
import { labelBox, layout, routeJoins, WIDTH } from "./layout";

// Read the actual AML through the catalog reader, then parse its output with the API's schema.
const datasets = datasetAnswer.array().parse(
  JSON.parse(
    execFileSync(
      "uv",
      [
        "run",
        "python",
        "-c",
        `
import json
from pathlib import Path
from metrics_book_runner.catalog.semantic import read_semantic

graph = read_semantic(Path("examples/ecommerce"))
def anchor(node):
    return dict(id=node.id, name=node.name, kind=node.kind, label=node.label,
                summary="", aliases=[], from_template=False)
answers = []
for dataset in sorted(graph.nodes.values(), key=lambda node: node.id):
    if dataset.kind != "dataset":
        continue
    models = [graph.nodes[edge.parent_id] for edge in graph.edges
              if edge.child_id == dataset.id and edge.edge_type == "contains"]
    models.sort(key=lambda node: node.name)
    answers.append(dict(
        **anchor(dataset), description=None, tags=[], dimensions=[], metrics=[], marts=[],
        truncated=False, catalog=dict(git_sha="sample", synced_at="2026-10-30T00:00:00Z"),
        models=[dict(**anchor(model), fields=[dict(
            name=field.name, label=field.label, type=field.attrs.get("type"),
            hidden=field.attrs["hidden"], primary_key=field.attrs["primary_key"])
            for edge in sorted(graph.edges, key=lambda edge: edge.child_id) if edge.parent_id == model.id
            and edge.edge_type == "contains"
            for field in [graph.nodes[edge.child_id]] if field.kind == "dimension"]) for model in models],
        relationships=[node.attrs for node in graph.nodes.values()
                       if node.kind == "relationship" and node.dataset == dataset.name]))
print(json.dumps(answers))
`,
      ],
      { cwd: resolve(process.cwd(), "../.."), encoding: "utf8" },
    ),
  ),
);

function segments(points: { x: number; y: number }[]) {
  return points.slice(1).map((end, index) => {
    const start = points[index];
    if (!start) throw new Error("Missing segment start");
    return [start, end] as const;
  });
}
it.each(datasets)(
  "routes every join around unrelated cards in $name",
  (dataset) => {
    const cards = layout(dataset);
    const joins = routeJoins(cards, dataset.relationships);
    expect(joins).toHaveLength(dataset.relationships.length);
    for (const { join, points } of joins) {
      const source = cards.find((card) => card.model.name === join.from.model);
      const target = cards.find((card) => card.model.name === join.to.model);
      if (!source || !target) throw new Error("Missing joined model");
      expect(points[0]?.x).toBe(source.x + WIDTH);
      expect(points.at(-1)?.x).toBe(target.x);
      for (const [card, field, point] of [
        [source, join.from.field, points[0]],
        [target, join.to.field, points.at(-1)],
      ] as const) {
        const top =
          card.y + 44 + card.rows.findIndex((row) => row.name === field) * 32;
        expect(point?.y).toBeGreaterThan(top);
        expect(point?.y).toBeLessThan(top + 32);
      }
      for (let index = 1; index < points.length; index++) {
        const first = points[index - 1];
        const second = points[index];
        if (!first || !second) throw new Error("Missing line segment");
        expect(first.x === second.x || first.y === second.y).toBe(true);
        for (const card of cards.filter(
          (card) => card !== source && card !== target,
        )) {
          for (let row = 0; row < card.rows.length; row++) {
            const top = card.y + 44 + row * 32;
            const touchesRow =
              first.y === second.y
                ? first.y >= top &&
                  first.y <= top + 32 &&
                  Math.max(first.x, second.x) >= card.x &&
                  Math.min(first.x, second.x) <= card.x + WIDTH
                : first.x >= card.x &&
                  first.x <= card.x + WIDTH &&
                  Math.max(first.y, second.y) >= top &&
                  Math.min(first.y, second.y) <= top + 32;
            expect(
              touchesRow,
              `${dataset.name}: a join touches an unrelated ${card.model.name} row`,
            ).toBe(false);
          }
          const crosses =
            first.y === second.y
              ? first.y > card.y &&
                first.y < card.y + card.height &&
                Math.max(first.x, second.x) > card.x &&
                Math.min(first.x, second.x) < card.x + WIDTH
              : first.x > card.x &&
                first.x < card.x + WIDTH &&
                Math.max(first.y, second.y) > card.y &&
                Math.min(first.y, second.y) < card.y + card.height;
          expect(
            crosses,
            `${dataset.name}: ${join.from.model}.${join.from.field} crosses ${card.model.name}`,
          ).toBe(false);
        }
      }
    }
    for (let firstIndex = 0; firstIndex < joins.length; firstIndex++) {
      for (const second of joins.slice(firstIndex + 1)) {
        const first = joins[firstIndex];
        if (!first) throw new Error("Missing routed join");
        for (const [start, end] of segments(first.points)) {
          for (const [otherStart, otherEnd] of segments(second.points)) {
            const shared =
              start.y === end.y && otherStart.y === otherEnd.y
                ? start.y === otherStart.y &&
                  Math.max(
                    Math.min(start.x, end.x),
                    Math.min(otherStart.x, otherEnd.x),
                  ) <
                    Math.min(
                      Math.max(start.x, end.x),
                      Math.max(otherStart.x, otherEnd.x),
                    )
                : start.x === end.x &&
                  otherStart.x === otherEnd.x &&
                  start.x === otherStart.x &&
                  Math.max(
                    Math.min(start.y, end.y),
                    Math.min(otherStart.y, otherEnd.y),
                  ) <
                    Math.min(
                      Math.max(start.y, end.y),
                      Math.max(otherStart.y, otherEnd.y),
                    );
            expect(shared, `${dataset.name}: two joins share a segment`).toBe(
              false,
            );
          }
        }
      }
    }
  },
);
it.each(datasets)(
  "keeps every join's lane off the cardinality labels in $name",
  (dataset) => {
    const joins = routeJoins(layout(dataset), dataset.relationships);
    const labels = joins.flatMap(({ start, end }) => [
      labelBox(start, "from"),
      labelBox(end, "to"),
    ]);
    for (const { join, points } of joins) {
      // The lane is the one segment placed freely; stubs and tracks sit clear of labels by construction.
      const [first, second] = [points[2], points[3]];
      if (!first || !second) throw new Error("Missing lane");
      for (const label of labels)
        expect(
          first.y >= label.top &&
            first.y <= label.bottom &&
            Math.max(first.x, second.x) >= label.left &&
            Math.min(first.x, second.x) <= label.right,
          `${dataset.name}: ${join.from.model} to ${join.to.model} runs through a label`,
        ).toBe(false);
    }
  },
);
it("covers every example dataset", () => {
  expect(datasets.map((dataset) => dataset.name)).toEqual([
    "ecommerce_customers",
    "ecommerce_exchange_rates",
    "ecommerce_inventory",
    "ecommerce_marketing",
    "ecommerce_operations",
    "ecommerce_profit",
    "ecommerce_returns",
    "ecommerce_sales",
    "ecommerce_site",
  ]);
});
