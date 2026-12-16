import { describe, expect, it } from "vitest";
import type { ShowDataset } from "../semantic/types.js";
import type { RowSchema } from "./catalog.js";
import type { PolicyTagNote } from "./catalog-shapes.js";
import {
  describeParts,
  exposes,
  type Field,
  hiddenFilter,
  layOut,
  namesRows,
} from "./metric-rows-layout.js";
import type { RowList } from "./metric-rows-plan.js";
import type { RowsFilter } from "./metric-rows-shapes.js";

const tag = (
  mask: Extract<PolicyTagNote, { masked: true }>["mask"],
  name = "pii",
): PolicyTagNote => ({
  name,
  description: null,
  masked: true,
  mask,
});
const field = (name: string, rest: Partial<Field> = {}): Field => ({
  name,
  label: null,
  type: "text",
  hidden: false,
  primary_key: false,
  calculated: false,
  tags: [],
  locked: false,
  ...rest,
});
const key = (name: string, rest: Partial<Field> = {}) =>
  field(name, { primary_key: true, ...rest });
const day = (name: string) => field(name, { type: "date" });

// Lines of orders of customers on days, returns of lines, and cohorts, which
// the days find and not the other way round.
const MODELS: Record<string, Field[]> = {
  lines: [
    key("line_id"),
    field("order_id", { hidden: true }),
    field("color"),
    field("note", { hidden: true }),
  ],
  orders: [
    key("order_id"),
    day("created"),
    field("customer_id"),
    field("email", { tags: [tag("sha256")] }),
    field("birth_year", { tags: [tag("year")] }),
  ],
  customers: [key("customer_id"), field("country")],
  returns: [key("return_id"), field("line_id", { hidden: true })],
  days: [key("day", { type: "date" }), day("month")],
  cohorts: [key("cohort_id"), day("month")],
};
const joins = [
  ["lines.order_id", "orders.order_id"],
  ["returns.line_id", "lines.line_id"],
  ["orders.customer_id", "customers.customer_id"],
  ["orders.created", "days.day"],
  ["days.month", "cohorts.month"],
].map(([from = "", to = ""]) => {
  const end = (at: string) => {
    const [model = "", name = ""] = at.split(".");
    return { model, field: name };
  };
  return {
    from: end(from),
    to: end(to),
    active: true,
    cardinality: "many_to_one" as const,
  };
});
function lay(
  part: Partial<RowList> & { model: string },
  models = MODELS,
  filtered = "days.day",
  row_scoped = false,
) {
  const schema = {
    models: Object.entries(models).map(([name, fields]) => ({
      name,
      label: null,
      fields,
    })),
    relationships: joins,
    row_scoped,
    truncated: false,
  } as unknown as RowSchema;
  const definition = {
    models: schema.models.map(({ name, fields }) => ({
      name,
      // anfra's own answer leaves hidden fields out.
      fields: fields
        .filter((each) => !each.hidden)
        .map((each) => ({ ...each, role: "dimension" })),
    })),
  } as unknown as ShowDataset;
  const fields = new Map(
    schema.models.flatMap((model) =>
      model.fields.map((each) => [`${model.name}.${each.name}`, each] as const),
    ),
  );
  const period: RowsFilter = {
    field: filtered,
    operator: "between",
    values: ["2026-08-01", "2026-08-31"],
  };
  return layOut(
    { name: "sales", label: "Sales", part: { ...SUM, ...part } },
    [period],
    definition,
    schema,
    fields,
  );
}
const SUM: RowList = {
  kind: "list",
  how: "sum",
  model: "lines",
  counted: null,
  aql: "sales",
  number: "sales",
  name: "sales",
  present: null,
  of: null,
  reads: [],
  pins: [],
  ignores: [],
  conditions: [],
};
const fieldsOf = (laid: ReturnType<typeof lay>) =>
  laid?.columns.map((column) => column.field ?? `= ${column.aql}`);

describe("the columns of a list", () => {
  it("lists the key, the day, the value, what the row belongs to, then the rest", () => {
    expect(fieldsOf(lay({ model: "lines" }))).toEqual([
      "lines.line_id",
      "days.day",
      "= sales",
      "lines.order_id",
      "lines.color",
    ]);
  });

  it("dates a row by its own field when that is what the period joins", () => {
    expect(fieldsOf(lay({ model: "orders" }))?.slice(0, 2)).toEqual([
      "orders.order_id",
      "orders.created",
    ]);
    expect(fieldsOf(lay({ model: "returns" }))?.[1]).toBe("days.day");
  });

  it("shows no date that would list a row once per day", () => {
    expect(fieldsOf(lay({ model: "cohorts" }))).toEqual([
      "cohorts.cohort_id",
      "= sales",
      "cohorts.month",
    ]);
  });

  it("lists a distinct count by the things counted, with their own columns", () => {
    expect(
      fieldsOf(
        lay({
          model: "orders",
          how: "distinct",
          counted: "orders.customer_id",
        }),
      ),
    ).toEqual(["orders.customer_id", "= sales", "customers.country"]);
    // Nothing says what a color is, so it has no more columns.
    expect(
      fieldsOf(
        lay({ model: "lines", how: "distinct", counted: "lines.color" }),
      ),
    ).toEqual(["lines.color", "= sales"]);
  });

  it.each(["orders", "customers"])(
    "lists a distinct count alone where %s hides the field it joins on",
    (model) => {
      const models = {
        ...MODELS,
        [model]: (MODELS[model] ?? []).map((each) =>
          each.name === "customer_id"
            ? { ...each, tags: [tag("sha256")] }
            : each,
        ),
      };
      const counted = {
        how: "distinct",
        counted: "orders.customer_id",
      } as const;
      const laid = lay({ model: "orders", ...counted }, models);
      expect(fieldsOf(laid)).toEqual(["orders.customer_id", "= sales"]);
      expect(laid?.hidden).toEqual(["country"]);
    },
  );

  it("leaves out a column whose mask cannot name a row, and says so", () => {
    const laid = lay({ model: "orders" });
    expect(fieldsOf(laid)).toContain("orders.email");
    expect(fieldsOf(laid)).not.toContain("orders.birth_year");
    expect(laid?.hidden).toEqual(["birth_year"]);
  });

  it("leaves out a masked field that is worked out, which may be a total", () => {
    const pay = { calculated: true, tags: [tag("sha256", "pay")] };
    const models = {
      ...MODELS,
      orders: [
        key("order_id"),
        field("pay_total", pay),
        field("initials", { calculated: true }),
      ],
    };
    const laid = lay({ model: "orders" }, models);
    expect(fieldsOf(laid)).not.toContain("orders.pay_total");
    expect(fieldsOf(laid)).toContain("orders.initials");
    expect(laid?.hidden).toEqual(["pay_total"]);
    // As the thing a distinct count lists, it names no row either.
    const counted = lay(
      { model: "orders", how: "distinct", counted: "orders.pay_total" },
      models,
    );
    expect(counted && namesRows(counted.key)).toBe(false);
    // Who may see the tag gets the column.
    const clear = { name: "pay", description: null, masked: false } as const;
    expect(namesRows(field("pay_total", { ...pay, tags: [clear] }))).toBe(true);
  });

  it("leaves out a time of day under row rules, and dates rows by the day", () => {
    const models = {
      ...MODELS,
      orders: [
        key("order_id"),
        day("created"),
        field("paid_at", { type: "datetime" }),
      ],
    };
    const part = { model: "orders" };
    expect(fieldsOf(lay(part, models))).toContain("orders.paid_at");
    const ruled = lay(part, models, "days.day", true);
    expect(fieldsOf(ruled)).toEqual([
      "orders.order_id",
      "orders.created",
      "= sales",
    ]);
    expect(ruled?.hidden).toEqual(["paid_at"]);
  });

  it("leaves out a field that is locked until its tag is declared", () => {
    const laid = lay(
      { model: "lines" },
      { ...MODELS, lines: [key("line_id"), field("color", { locked: true })] },
    );
    expect(fieldsOf(laid)).not.toContain("lines.color");
    expect(laid?.hidden).toEqual(["color"]);
  });

  it("has no list where no one key names a row", () => {
    for (const fields of [[field("color")], [key("a"), key("b")]])
      expect(lay({ model: "lines" }, { ...MODELS, lines: fields })).toBeNull();
  });
});

describe("what a list would give away", () => {
  const fields = new Map<string, Field>([
    ["staff.staff_id", key("staff_id")],
    ["staff.salary", field("salary", { tags: [tag("null", "pay")] })],
    ["staff.email", field("email", { tags: [tag("sha256")] })],
    ["staff.hours", field("hours", { type: "number" })],
    ["staff.left", field("left", { locked: true })],
  ]);
  const told = (
    part: Partial<RowList>,
    masked: string[],
    behind: string[] | undefined = [],
  ) => {
    const found = exposes(
      { ...SUM, model: "staff", ...part },
      masked,
      behind,
      fields,
    );
    return found && (found.tag?.name ?? "locked");
  };

  it("lists a plain value beside a masked column", () => {
    expect(told({ reads: ["staff.hours"] }, ["pay", "pii"])).toBeNull();
    expect(told({ reads: ["staff.hours"] }, [])).toBeNull();
  });

  it("gives a value away that is worked out from a masked field", () => {
    for (const how of ["sum", "average", "median", "lowest"] as const)
      expect(told({ how, reads: ["staff.salary"] }, ["pay"])).toBe("pay");
    // The plan knows a tag the catalog does not show on the field yet, and one
    // that sits on the measure and on no field.
    expect(told({ reads: ["staff.hours"] }, ["pay"], ["pay"])).toBe("pay");
    expect(told({ reads: ["staff.hours"] }, ["new"], ["new"])).toBe("new");
    expect(told({ reads: ["staff.left"] }, [])).toBe("locked");
  });

  it("counts masked values, since each row adds 1", () => {
    const of = "staff.email";
    expect(
      told({ how: "distinct", counted: of, of }, ["pii"], ["pii"]),
    ).toBeNull();
    expect(
      told({ how: "count", present: of, of }, ["pii"], ["pii"]),
    ).toBeNull();
    // A count inside a sum is read like any value.
    expect(told({ reads: [of] }, ["pii"])).toBe("pii");
  });

  it("gives a condition away by being in the list", () => {
    const part = { how: "count", of: "staff.email" } as const;
    expect(told({ ...part, reads: ["staff.salary"] }, ["pay"])).toBe("pay");
    // A count of one masked field that another reaches as well.
    expect(told(part, ["pii", "pay"], ["pay", "pii"])).toBe("pay");
  });

  it("is closed where what is read is not known", () => {
    // A field the catalog does not show may be the tagged one.
    expect(told({ reads: ["staff.unlisted"] }, ["pii"])).toBe("pii");
    expect(told({ reads: ["staff.unlisted"] }, [])).toBeNull();
    // A plan that shows no column behind the number, a count's too.
    const part = { how: "count", of: "staff.email" } as const;
    expect(
      exposes({ ...SUM, ...part }, ["pii"], undefined, fields),
    ).toMatchObject({ tag: { name: "pii" } });
  });
});

describe("the filters a caller sends", () => {
  it("pick no rows by a masked or a locked field, whatever they ask of it", () => {
    const fields = new Map([
      ["staff.salary", field("salary", { tags: [tag("null", "pay")] })],
      ["staff.left", field("left", { locked: true })],
      ["staff.hired", field("hired", { type: "date", tags: [tag("year")] })],
      ["staff.team", field("team")],
    ]);
    const filter = (at: string): RowsFilter => ({
      field: at,
      operator: "is_not_null",
    });
    const team = filter("staff.team");
    expect(hiddenFilter([], fields)).toBeNull();
    expect(hiddenFilter([team], fields)).toBeNull();
    expect(hiddenFilter([team, filter("staff.salary")], fields)).toMatchObject({
      tag: { name: "pay" },
    });
    expect(hiddenFilter([filter("staff.left")], fields)).toEqual({ tag: null });
    expect(
      hiddenFilter(
        [
          {
            field: "staff.hired",
            operator: "between",
            values: ["2026-08-01", "2026-08-31"],
          },
        ],
        fields,
      ),
    ).toMatchObject({ tag: { name: "pii" } });
  });
});

describe("the parts of a number", () => {
  it("names a single part apart from its metric, and says what it is of its field", () => {
    const named = (part: Partial<RowList>, label: string | null = null) =>
      describeParts(
        [{ ...SUM, name: null, ...part }],
        {
          models: [{ name: "lines", fields: [{ name: "sales", label }] }],
        } as unknown as ShowDataset,
        new Map([["lines.amount", field("amount", { label: "Amount" })]]),
        { name: "sales", label: "Sales", format: null },
      ).map((each) => [each.name, each.label]);
    expect(named({ how: "lowest", reads: ["lines.amount"] })).toEqual([
      ["amount", "Lowest of Amount"],
    ]);
    expect(named({ how: "count", of: "lines.amount" })).toEqual([
      ["amount", "Count of Amount"],
    ]);
    // sales = lines.sales / 1000: the part's name is never the metric's.
    expect(named({ name: "lines.sales" }, "Line sales")).toEqual([
      ["sales_2", "Line sales"],
    ]);
    expect(named({ name: "lines.sales" })).toEqual([["sales_2", "sales"]]);
    expect(named({ name: "sales" })).toEqual([["sales", "Sales"]]);
  });

  it("names a part that has no list by the metric it reads", () => {
    const named = describeParts(
      [
        SUM,
        {
          kind: "none",
          why: "conditional",
          aql: "case(when: plan is not null, then: plan)",
          name: null,
        },
        { kind: "none", why: "conditional", aql: "case(when: 1)", name: null },
      ],
      {
        metrics: [
          { name: "sales", label: "Sales" },
          { name: "plan", label: "Plan" },
        ],
      } as unknown as ShowDataset,
      new Map(),
      { name: "variance", label: "Variance", format: null },
    );
    expect(named.map(({ name, label }) => [name, label])).toEqual([
      ["sales", "Sales"],
      ["plan", "Plan"],
      ["part_3", "Part 3"],
    ]);
  });
});
