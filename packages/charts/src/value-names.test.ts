import { expect, test } from "vitest";
import cases from "./value-name-cases.json" with { type: "json" };
import {
  valueDescription,
  valueMatches,
  valueName,
  valueNamerSource,
} from "./value-names.js";

const CATEGORY = cases.field;
const names = {
  [CATEGORY]: { names: cases.names },
  "orders.order": { key: true },
} as const;

// Already written for people, not a code, or what a mask or a flag leaves
// behind: shown as stored. The notification text reads the same cases.
test.each(cases.codes)("%s reads %s", (value, name) => {
  expect(valueName(value!, CATEGORY)).toBe(name);
});

test("a project's own name wins, whatever it is", () => {
  for (const [value, name] of cases.named)
    expect(valueName(value!, CATEGORY, names)).toBe(name);
  expect(valueName("tv", "dim_ads.medium", names)).toBe("Tv");
});

test("an id is shown as it is stored", () => {
  for (const [value, name] of cases.key_values)
    expect(
      valueName(value ?? "", CATEGORY, { [CATEGORY]: { key: true } }),
    ).toBe(name);
  for (const field of cases.id_fields)
    expect(valueName("cus_a1b2", field)).toBe("cus_a1b2");
  expect(valueName("web_a1", "orders.order", names)).toBe("web_a1");
  expect(valueName("paid_search", "orders.order", names)).toBe("Paid Search");
  expect(valueName("not_paid", "orders.paid")).toBe("Not Paid");
});

test("a value named like an object's own property keeps its name", () => {
  expect(valueName("constructor", CATEGORY, names)).toBe("Constructor");
  expect(valueName("tv", "constructor", names)).toBe("Tv");
});

test("a search finds the name and the code", () => {
  for (const query of ["gifts", "gift_c", " CARDS "])
    expect(valueMatches(query, "gift_card", "Gifts & Cards")).toBe(true);
  expect(valueMatches("shoe", "gift_card", "Gifts & Cards")).toBe(false);
});

test("a frame's script names values with the same function", () => {
  const named = new Function(`return ${valueNamerSource(names)}`)() as (
    value: string,
    field: string,
  ) => string;
  for (const [value, name] of cases.named)
    expect(named(value!, CATEGORY)).toBe(name);
  expect(named("utm_source", CATEGORY)).toBe("UTM Source");
  expect(valueNamerSource({ a: { names: { b: "</script>" } } })).not.toContain(
    "</script>",
  );
});

test("a value's description is read by its stored value and field, never its name", () => {
  const fields = {
    "orders.status": {
      names: { partial: "Part shipped" },
      descriptions: { partial: "Some lines have shipped." },
    },
  } as const;
  expect(valueDescription("partial", "orders.status", fields)).toBe(
    "Some lines have shipped.",
  );
  expect(valueDescription("Part shipped", "orders.status", fields)).toBe(
    undefined,
  );
  expect(valueDescription("partial", "orders.other", fields)).toBe(undefined);
  expect(valueDescription("toString", "orders.status", fields)).toBe(undefined);
  expect(valueDescription("partial", "__proto__", fields)).toBe(undefined);
});

test("reads a metric link in a description as a name", () => {
  const fields = {
    "orders.status": { descriptions: { open: "Counted in [[open_orders]]." } },
  };
  expect(valueDescription("open", "orders.status", fields)).toBe(
    "Counted in Open Orders.",
  );
});
