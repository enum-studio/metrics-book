import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { RowSchema } from "./catalog.js";
import { joinsOf } from "./metric-rows-joins.js";
import type { ModelPair } from "./metric-rows-plan.js";

// The cases `mb check` is held to as well (apps/cli/tests/metric_values).
const CASES = JSON.parse(
  readFileSync(
    new URL(
      "../../../../apps/cli/tests/metric_values/ways.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  name: string;
  joins: [string, ">" | "=" | "interval", string, boolean][];
  from: string;
  to: string;
  way: "only" | "unsure" | "none";
}[];

describe("the way from a row to another model", () => {
  it.each(CASES)("$name: $way", ({ joins, from, to, way }) => {
    const relationships = joins.flatMap(
      ([a, operator, b, active]): RowSchema["relationships"] =>
        operator === ">"
          ? [
              {
                from: { model: a, field: `${b}_id` },
                to: { model: b, field: `${b}_id` },
                active,
                cardinality: "many_to_one",
                direction: "one_way",
              },
            ]
          : [],
    );
    // As the catalog names them: an interval join only where it is active.
    const pairs = (wanted: string) =>
      joins.flatMap(([a, operator, b, active]): ModelPair[] =>
        operator === wanted && (active || wanted === "=") ? [[a, b]] : [],
      );
    const found = joinsOf(relationships, pairs("="), pairs("interval")).way(
      from,
      to,
    );
    expect(found === null ? "none" : found.only ? "only" : "unsure").toBe(way);
  });
});
