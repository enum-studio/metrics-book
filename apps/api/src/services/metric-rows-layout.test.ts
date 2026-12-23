import { describe, expect, it } from "vitest";
import type { ShowDataset } from "../semantic/types.js";
import type { RowSchema } from "./catalog.js";
import type { PolicyTagNote } from "./catalog-shapes.js";
import {
  NO_CHOICE,
  describeParts,
  exposes,
  type Field,
  hiddenFilter,
  layOut,
  namesRows,
  type Taken,
} from "./metric-rows-layout.js";
import { planRows, type RowList } from "./metric-rows-plan.js";
import type { RowsFilter } from "./metric-rows-shapes.js";

/** A tag this reader may see the values of. */
const SEEN: PolicyTagNote = { name: "pii", description: null, masked: false };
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
  format: null,
  hidden: false,
  primary_key: false,
  calculated: false,
  reads: [],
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
const ONE_WAY = new Set(["orders.customer_id"]);
const joinsFrom = (pairs: string[][]) =>
  pairs.map(([from = "", to = ""]) => {
    const end = (at: string) => {
      const [model = "", name = ""] = at.split(".");
      return { model, field: name };
    };
    return {
      from: end(from),
      to: end(to),
      active: true,
      cardinality: "many_to_one" as const,
      direction: ONE_WAY.has(from)
        ? ("one_way" as const)
        : ("two_way" as const),
    };
  });
const joins = joinsFrom([
  ["lines.order_id", "orders.order_id"],
  ["returns.line_id", "lines.line_id"],
  ["orders.customer_id", "customers.customer_id"],
  ["orders.created", "days.day"],
  ["days.month", "cohorts.month"],
]);
// What each model's measures read.
const MEASURES: Record<string, Record<string, string[] | null>> = {
  orders: {
    total: ["orders.order_id"],
    doubled: ["orders.total"],
    abroad: ["orders.order_id", "customers.country"],
    of_lines: ["lines.count"],
    unread: null,
  },
  lines: { count: ["lines.line_id"] },
};
function lay(
  part: Partial<RowList> & { model: string },
  models = MODELS,
  filtered = "days.day",
  row_scoped = false,
  choice: Partial<Parameters<typeof layOut>[5]> = {},
  taken: Taken = "all",
  relationships = joins,
  told: Pick<RowSchema, "truncated" | "unsure_joins" | "interval_joins"> = {
    truncated: false,
    unsure_joins: [],
    interval_joins: [],
  },
) {
  const schema = {
    models: Object.entries(models).map(([name, fields]) => ({
      name,
      label: null,
      measures: MEASURES[name] ?? {},
      fields,
    })),
    relationships,
    row_scoped,
    ...told,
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
    {
      name: "sales",
      label: "Sales",
      format: "#,##0.00",
      part: { ...SUM, ...part },
    },
    [period],
    definition,
    schema,
    fields,
    { ...NO_CHOICE, columns: () => undefined, ruled: [], ...choice },
    taken,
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
  narrows: null,
  present: null,
  of: null,
  reads: [],
  pins: [],
  switches: [],
  ignores: [],
  conditions: [],
  steps: [],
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

  it("carries the number format of each field and of the value", () => {
    const size = field("size", { type: "number", format: "0.0" });
    const laid = lay(
      { model: "lines" },
      { ...MODELS, lines: [...(MODELS.lines ?? []), size] },
    );
    const formats = new Map(
      laid?.columns.map(({ name, format }) => [name, format]),
    );
    expect(formats.get("size")).toBe("0.0");
    expect(formats.get("color")).toBeNull();
    expect(formats.get("sales")).toBe("#,##0.00");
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

  it("takes no date past a join that an interval join stands beside", () => {
    const over = (a: string, b: string, model: string) =>
      lay({ model }, MODELS, "days.day", false, {}, "all", joins, {
        truncated: false,
        unsure_joins: [],
        interval_joins: [[a, b]],
      })?.columns.map(({ field: at, role }) => [at, role]);
    // The filter may take the interval join, which finds a line many days.
    for (const [a, b] of [
      ["orders", "days"],
      ["days", "orders"],
    ] as const) {
      const lines = over(a, b, "lines");
      expect(lines?.filter(([at]) => at?.startsWith("days."))).toEqual([]);
      const orders = over(a, b, "orders");
      expect(orders).toContainEqual(["orders.created", "other"]);
      expect(orders?.map(([, role]) => role)).not.toContain("date");
    }
    // Elsewhere it changes nothing.
    expect(over("customers", "days", "lines")).toContainEqual([
      "days.day",
      "date",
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

describe("the columns a project chooses", () => {
  const CUSTOMER = {
    page: "customers/[customer_id]",
    key: "customers.customer_id",
    label: "customers.name",
  };
  const PEOPLE = {
    ...MODELS,
    customers: [key("customer_id"), field("name"), field("country")],
  };
  const choosing = (...chosen: string[]) => ({
    columns: () => (chosen.length === 0 ? undefined : chosen),
    entity: (at: string) => (at === CUSTOMER.key ? CUSTOMER : undefined),
    named: (at: string) => (at === CUSTOMER.label ? CUSTOMER : undefined),
  });
  const laying = (
    model: string,
    chosen: string[],
    models: Record<string, Field[]> = PEOPLE,
    {
      ruled,
      taken,
      ...part
    }: { ruled?: string[]; taken?: Taken } & Partial<RowList> = {},
  ) => {
    const laid = lay(
      { model, ...part },
      models,
      "days.day",
      ruled !== undefined,
      { ...choosing(...chosen), ruled: ruled ?? [] },
      taken,
    );
    if (laid === null) throw new Error("no list");
    return {
      ...laid,
      shown: laid.columns.flatMap((each) =>
        each.shown ? [each.field ?? "value"] : [],
      ),
      at: (at: string) => laid.columns.find((each) => each.field === at),
    };
  };
  const masked = (model: string, name: string, rest: Partial<Field>) => ({
    ...PEOPLE,
    [model]: PEOPLE[model as keyof typeof PEOPLE].map((each) =>
      each.name === name ? { ...each, ...rest } : each,
    ),
  });

  it("are shown in their order, then the value; the rest follows for the CSV", () => {
    const laid = laying("lines", [
      "customers.country",
      "lines.color",
      "orders.email",
    ]);
    expect(laid.shown).toEqual([
      "customers.country",
      "lines.color",
      "orders.email",
      "value",
    ]);
    expect(fieldsOf(laid)).toEqual([
      "customers.country",
      "lines.color",
      "orders.email",
      "= sales",
      "lines.line_id",
      "days.day",
      "lines.order_id",
    ]);
    expect(laid.columns.map(({ role }) => role)).toEqual([
      "other",
      "other",
      "other",
      "value",
      "key",
      "date",
      "other",
    ]);
  });

  it("may hold the key and the period's date themselves", () => {
    const laid = laying("orders", ["orders.created", "orders.order_id"]);
    expect(laid.shown).toEqual(["orders.created", "orders.order_id", "value"]);
    expect(laid.columns.slice(0, 2).map(({ role }) => role)).toEqual([
      "date",
      "key",
    ]);
  });

  it("show the key where the reader may have none of them", () => {
    const laid = laying("orders", ["orders.birth_year"]);
    expect(laid.shown).toEqual(["orders.order_id", "value"]);
    expect(laid.hidden).toEqual(["birth_year"]);
  });

  it("leave out what this dataset or this reader does not have, unnamed", () => {
    const laid = laying("orders", [
      "cities.city",
      "returns.note",
      "lines.color",
    ]);
    // No way leads from an order to one return or one line.
    expect(laid.shown).toEqual(["orders.order_id", "value"]);
    expect(laid.hidden).toEqual(["birth_year"]);
  });

  it.each([
    ["lines", "order_id"],
    ["orders", "order_id"],
    ["orders", "customer_id"],
    ["customers", "customer_id"],
  ])("are not joined on %s.%s where it is masked or locked", (model, name) => {
    for (const rest of [{ tags: [tag("sha256")] }, { locked: true }]) {
      const laid = laying(
        "lines",
        ["customers.country", "lines.color"],
        masked(model, name, rest),
      );
      expect(laid.shown).toEqual(["lines.color", "value"]);
      expect(laid.hidden).toContain("country");
    }
  });

  it("show a hash and leave out what no mask can name", () => {
    const hashed = laying(
      "orders",
      ["customers.country"],
      masked("customers", "country", { tags: [tag("sha256")] }),
    );
    expect(hashed.shown).toEqual(["customers.country", "value"]);
    for (const rest of [
      { tags: [tag("null")] },
      { locked: true },
      { calculated: true, tags: [tag("sha256")] },
    ]) {
      const laid = laying(
        "orders",
        ["customers.country"],
        masked("customers", "country", rest),
      );
      expect(laid.shown).toEqual(["orders.order_id", "value"]);
      expect(laid.hidden).toContain("country");
    }
  });

  it("are joined under row rules only where every ruled model is reached", () => {
    const ruled = (...models: string[]) =>
      laying("lines", ["orders.email", "customers.country"], PEOPLE, {
        ruled: models,
      });
    expect(ruled("customers").shown).toEqual([
      "orders.email",
      "customers.country",
      "value",
    ]);
    const orders = ruled("orders");
    expect(orders.shown).toEqual(["orders.email", "value"]);
    expect(orders.hidden).toContain("country");
    // A rule nobody can place closes every join.
    expect(ruled().shown).toEqual(["lines.line_id", "value"]);
    expect(ruled("orders", "returns").hidden).toEqual(["email", "country"]);
  });

  it("lose rows through a two-way join, but not where a rule asks for them", () => {
    const losing = (laid: ReturnType<typeof laying>) =>
      laid.columns.flatMap((each) => (each.loses ? [each.field] : []));
    const chosen = ["orders.email", "customers.country"];
    expect(losing(laying("lines", chosen))).toEqual(chosen);
    expect(losing(laying("orders", ["customers.country"]))).toEqual([]);
    expect(
      losing(laying("lines", chosen, PEOPLE, { ruled: ["orders"] })),
    ).toEqual([]);
    const fewer = laying("lines", [...chosen, "lines.color"], PEOPLE, {
      taken: "lossless",
    });
    expect(fewer.shown).toEqual(["lines.color", "value"]);
    expect(fewer.dropped.map(({ name }) => name)).toEqual(["email", "country"]);
    expect(
      laying("orders", ["customers.country"], PEOPLE, {
        taken: "own",
      }).dropped.map(({ name }) => name),
    ).toEqual(["country"]);
  });

  it("are the counted thing's for a distinct count", () => {
    const laid = laying(
      "orders",
      ["customers.name", "customers.customer_id"],
      PEOPLE,
      { how: "distinct", counted: "orders.customer_id" },
    );
    // Each adds 1, so the value is not shown.
    expect(laid.shown).toEqual(["customers.name", "orders.customer_id"]);
    expect(laid.at("customers.name")?.link).toEqual({
      page: CUSTOMER.page,
      key: "customer_id",
    });
  });

  describe("where a model is reached from the thing and from its rows", () => {
    const WORLD = {
      orders: [
        key("order_id"),
        field("customer_id"),
        field("payer_id"),
        field("country_id"),
      ],
      customers: [
        key("customer_id"),
        field("name"),
        field("country_id"),
        field("referrer_id"),
      ],
      countries: [key("country_id"), field("country")],
    };
    const BUYER = ["orders.customer_id", "customers.customer_id"];
    const PAYER = ["orders.payer_id", "customers.customer_id"];
    const SHIPPED_TO = ["orders.country_id", "countries.country_id"];
    const LIVES_IN = ["customers.country_id", "countries.country_id"];
    const REFERRED_BY = ["customers.referrer_id", "customers.customer_id"];
    const ORDERS = { model: "orders" };
    const BUYERS = {
      ...ORDERS,
      how: "distinct",
      counted: "orders.customer_id",
    } as const;
    const REFERRERS = {
      model: "customers",
      how: "distinct",
      counted: "customers.referrer_id",
    } as const;
    it.each([
      // The order's country is not the customer's.
      ["the rows alone", BUYERS, [BUYER, SHIPPED_TO], ["customers.name"]],
      [
        "the thing alone",
        BUYERS,
        [BUYER, LIVES_IN],
        ["customers.name", "countries.country"],
      ],
      ["both", BUYERS, [BUYER, LIVES_IN, SHIPPED_TO], ["customers.name"]],
      // Nothing says which customer anfra would take.
      ["the thing twice", BUYERS, [BUYER, PAYER, LIVES_IN], []],
      [
        "two ways, for the rows",
        ORDERS,
        [BUYER, LIVES_IN, SHIPPED_TO],
        ["customers.name"],
      ],
      [
        "one way, for the rows",
        ORDERS,
        [BUYER, LIVES_IN],
        ["customers.name", "countries.country"],
      ],
      // A row's own columns are not those of the row it points at.
      ["a model that names itself", REFERRERS, [REFERRED_BY, LIVES_IN], []],
    ])("lists only what is the thing's: %s", (_, part, pairs, expected) => {
      const laid = lay(
        part,
        WORLD,
        "orders.order_id",
        false,
        { columns: () => ["customers.name", "countries.country"] },
        "all",
        joinsFrom(pairs),
      );
      expect(
        fieldsOf(laid)?.filter((at) =>
          ["customers.name", "countries.country"].includes(at),
        ),
      ).toEqual(expected);
      expect(laid?.hidden).toEqual([]);
    });
  });

  describe("where another join may lead to the model", () => {
    const shownOver = (
      part: Partial<RowList>,
      told?: Parameters<typeof lay>[7],
      chosen: string[] = ["customers.name"],
    ) =>
      lay(
        { model: "orders", ...part },
        PEOPLE,
        "days.day",
        false,
        choosing(...chosen),
        "all",
        joins,
        told,
      );
    const sure = { truncated: false, unsure_joins: [], interval_joins: [] };
    const BUYERS = { how: "distinct", counted: "orders.customer_id" } as const;
    const over = (a: string, b: string): [string, string][] => [[a, b]];
    it.each<
      [string, Partial<RowList>, Parameters<typeof lay>[7] | undefined, boolean]
    >([
      ["none does", {}, sure, true],
      [
        "the number sets one",
        { switches: over("orders", "customers") },
        sure,
        false,
      ],
      ["the number sets one unread", { switches: null }, sure, false],
      [
        "the number sets one elsewhere",
        { switches: over("orders", "days") },
        sure,
        true,
      ],
      [
        "the catalog holds it not",
        {},
        { ...sure, unsure_joins: over("customers", "orders") },
        false,
      ],
      [
        "it leads on from another model",
        {},
        {
          ...sure,
          unsure_joins: [
            ["orders", "days"],
            ["days", "customers"],
          ],
        },
        false,
      ],
      [
        "an interval join leads on from another model",
        {},
        {
          ...sure,
          interval_joins: [
            ["orders", "days"],
            ["days", "customers"],
          ],
        },
        true,
      ],
      [
        "an interval join stands beside the one taken",
        {},
        { ...sure, interval_joins: over("customers", "orders") },
        false,
      ],
      ["the catalog does not say", {}, { ...sure, unsure_joins: null }, false],
      ["the catalog is cut short", {}, { ...sure, truncated: true }, false],
    ])("names no one else: %s", (_, part, told, named) => {
      for (const each of [part, { ...BUYERS, ...part }])
        for (const chosen of [["customers.name"], []]) {
          const laid = shownOver(each, told, chosen);
          const at = laid?.columns.find(
            ({ field }) => field === "customers.name",
          );
          // A count of customers with no choice has their own columns.
          expect(at !== undefined, JSON.stringify([each, chosen])).toBe(named);
          if (!named)
            expect(laid?.columns.every(({ link }) => link === null)).toBe(true);
          expect(fieldsOf(laid)).toContain("orders.customer_id");
        }
    });
  });

  describe("a dimension worked out from another model", () => {
    const reading = (
      at: "orders" | "customers",
      reads: string[] | null,
      more: Field[] = [],
    ): Record<string, Field[]> => ({
      ...PEOPLE,
      [at]: [
        ...((PEOPLE as Record<string, Field[]>)[at] ?? []),
        field("worked_out", { calculated: true, reads }),
        ...more,
      ],
    });
    const HOME = reading("orders", ["customers.country"]);
    const shownOf = (
      models: Record<string, Field[]>,
      model = "orders",
      told: Partial<Parameters<typeof lay>[7]> = {},
      part: Partial<RowList> = {},
      chosen = "orders.worked_out",
    ) =>
      lay(
        { model, ...part },
        models,
        "days.day",
        false,
        choosing(chosen),
        "all",
        joins,
        { truncated: false, unsure_joins: [], interval_joins: [], ...told },
      )?.columns.some((each) => each.field === chosen);

    it("is taken only where one way leads to that model", () => {
      const beside: [string, string][] = [["customers", "orders"]];
      for (const model of ["orders", "lines"]) {
        expect(shownOf(HOME, model)).toBe(true);
        expect(shownOf(HOME, model, { interval_joins: beside })).toBe(false);
        expect(shownOf(HOME, model, { unsure_joins: beside })).toBe(false);
        expect(shownOf(HOME, model, { unsure_joins: null })).toBe(false);
        expect(shownOf(HOME, model, { truncated: true })).toBe(false);
      }
      // A join the number sets is not the dimension's.
      expect(shownOf(HOME, "orders", {}, { switches: beside })).toBe(true);
      // Nor is a model nothing is told of.
      expect(shownOf(reading("orders", ["staff.name"]))).toBe(false);
    });

    it("goes the way of its own model alone, whatever else the rows lead to", () => {
      // An order ships to a city of its own, beside its customer's home.
      const customers = reading("customers", ["cities.name"]);
      const homes = {
        ...customers,
        orders: [
          ...(customers.orders ?? []),
          field("city_id"),
          field("buyer_home", { reads: ["customers.worked_out"] }),
        ],
        cities: [key("city_id"), field("name")],
      };
      const lives = ["customers.country", "cities.city_id"];
      const ships = ["orders.city_id", "cities.city_id"];
      const over = (
        more: string[][],
        told: Partial<Parameters<typeof lay>[7]> = {},
      ) =>
        ["customers.worked_out", "orders.buyer_home"].flatMap((at) =>
          [
            { model: "orders" },
            { model: "orders", counted: "orders.customer_id" },
          ].map((part) =>
            lay(
              part,
              homes,
              "days.day",
              false,
              choosing(at),
              "all",
              [...joins, ...joinsFrom(more)],
              {
                truncated: false,
                unsure_joins: [],
                interval_joins: [],
                ...told,
              },
            )?.columns.some((each) => each.field === at),
          ),
        );
      // A list of the customers counted shows no column of the orders.
      const shown = [true, true, true, false];
      const none = [false, false, false, false];
      expect(over([lives])).toEqual(shown);
      expect(over([lives, ships])).toEqual(shown);
      expect(over([ships])).toEqual(none);
      for (const [pair, expected] of [
        [["orders", "cities"], shown],
        [["customers", "cities"], none],
      ] as const)
        for (const told of ["interval_joins", "unsure_joins"])
          expect(
            over([lives], { [told]: [pair] }),
            `${told} of ${pair.join(" and ")}`,
          ).toEqual(expected);
    });

    it("is left out of a cut catalog, also one of its own model alone", () => {
      const own = reading("orders", ["orders.email"]);
      expect(shownOf(own)).toBe(true);
      for (const told of [{ truncated: true }, { unsure_joins: null }]) {
        expect(shownOf(own, "orders", told)).toBe(false);
        expect(shownOf(own, "orders", told, {}, "orders.customer_id")).toBe(
          true,
        );
      }
    });

    it("dates a row only where it may be a column", () => {
      const roleOf = (reads: string[] | null, chosen: object) => {
        const month = field("worked_out", { type: "date", reads });
        return lay(
          { model: "orders" },
          { ...PEOPLE, orders: [...(MODELS.orders ?? []), month] },
          "orders.worked_out",
          false,
          chosen,
        )?.columns.find((each) => each.field === "orders.worked_out")?.role;
      };
      for (const chosen of [{}, choosing("orders.worked_out")]) {
        expect(roleOf([], chosen)).toBe("date");
        expect(roleOf(["days.month"], chosen)).toBe("date");
        for (const unsure of [null, ["lines.count"], ["cohorts.unknown"]])
          expect(roleOf(unsure, chosen)).toBeUndefined();
      }
    });

    it("is left out where it names another's measure or what is not certain", () => {
      expect(shownOf(reading("orders", null))).toBe(false);
      for (const name of [
        "lines.count",
        "orders.of_lines",
        "orders.unread",
        "orders.unknown",
      ])
        expect(shownOf(reading("orders", [name])), name).toBe(false);
      const through = reading(
        "orders",
        ["orders.home"],
        [field("home", { reads: null })],
      );
      expect(shownOf(through)).toBe(false);
    });

    it("is followed through a measure of its own model", () => {
      const beside: [string, string][] = [["customers", "orders"]];
      for (const [name, sure] of [
        ["orders.total", true],
        ["orders.doubled", true],
        ["orders.abroad", false],
      ] as const) {
        const models = reading("orders", [name]);
        expect(shownOf(models), name).toBe(true);
        expect(
          shownOf(models, "orders", { interval_joins: beside }),
          name,
        ).toBe(sure);
      }
    });

    it("is followed through the fields it names", () => {
      const through = reading(
        "orders",
        ["orders.home"],
        [field("home", { reads: ["customers.country"] })],
      );
      const beside: [string, string][] = [["customers", "orders"]];
      expect(shownOf(through)).toBe(true);
      expect(shownOf(through, "orders", { interval_joins: beside })).toBe(
        false,
      );
    });

    it("may add up the rows that lead to its own model", () => {
      const spent = reading("customers", ["orders.order_id"]);
      const at = "customers.worked_out";
      expect(shownOf(spent, "customers", {}, {}, at)).toBe(true);
      expect(
        shownOf(
          spent,
          "customers",
          { interval_joins: [["customers", "orders"]] },
          {},
          at,
        ),
      ).toBe(false);
    });

    it("is joined as a column of that model is", () => {
      const chosen = ["orders.worked_out"];
      // Its join may lose a row, and may be left out for it.
      const early = reading("orders", ["days.month"]);
      expect(laying("orders", chosen, early).at(chosen[0] ?? "")).toMatchObject(
        { loses: true, joined: true },
      );
      for (const taken of ["lossless", "own"] as const)
        expect(
          laying("orders", chosen, early, { taken }).dropped.map(
            ({ name }) => name,
          ),
        ).toEqual(["worked_out"]);
      // No query joins on a masked key, or past the model a row rule reads.
      const closed = {
        ...HOME,
        customers: (HOME.customers ?? []).map((each) =>
          each.name === "customer_id"
            ? { ...each, tags: [tag("sha256")] }
            : each,
        ),
      };
      expect(laying("orders", chosen, closed).hidden).toContain("worked_out");
      expect(
        laying("orders", chosen, HOME, { ruled: ["orders"] }).hidden,
      ).toContain("worked_out");
      expect(
        laying("orders", chosen, HOME, { ruled: ["customers"] }).shown,
      ).toContain("orders.worked_out");
    });
  });

  it("do not name a hidden field among those left out", () => {
    const laid = laying(
      "orders",
      ["customers.country", "customers.name"],
      masked("customers", "name", { hidden: true, locked: true }),
    );
    expect(laid.shown).toEqual(["customers.country", "value"]);
    expect(laid.hidden).toEqual(["birth_year"]);
  });

  it("name what an id points at where an entity page declares it", () => {
    const laid = laying("orders", []);
    expect(laid.shown).toEqual([
      "orders.order_id",
      "orders.created",
      "value",
      "customers.name",
      "orders.email",
    ]);
    expect(laid.at("orders.customer_id")?.shown).toBe(false);
    expect(laid.at("customers.name")?.link).toEqual({
      page: CUSTOMER.page,
      key: "customer_id",
    });
  });

  it.each([
    [
      "the name is masked",
      masked("customers", "name", { tags: [tag("null")] }),
    ],
    [
      "the name is hashed",
      masked("customers", "name", { tags: [tag("sha256")] }),
    ],
    [
      "the id is masked",
      masked("orders", "customer_id", { tags: [tag("sha256")] }),
    ],
    // A tag may mean a person, also to a reader who may see the value.
    ["the name has a tag", masked("customers", "name", { tags: [SEEN] })],
    ["the id has a tag", masked("orders", "customer_id", { tags: [SEEN] })],
    ["the key has a tag", masked("customers", "customer_id", { tags: [SEEN] })],
  ])("keep the id where %s", (_, models) => {
    const laid = laying("orders", [], models);
    expect(laid.shown).toContain("orders.customer_id");
    expect(fieldsOf(laid)).not.toContain("customers.name");
    expect(laid.columns.every(({ link }) => link === null)).toBe(true);
    expect(laid.hidden).not.toContain("name");
  });

  it("name by a tagged label only what the project chose, for who may see it", () => {
    const models = masked("customers", "name", { tags: [SEEN] });
    expect(laying("orders", ["customers.name"], models).shown[0]).toBe(
      "customers.name",
    );
  });

  it("keep the id under a rule the name does not reach, and over a two-way join", () => {
    expect(laying("orders", [], PEOPLE, { ruled: ["orders"] }).shown).toContain(
      "orders.customer_id",
    );
    const order = { page: "o", key: "orders.order_id", label: "orders.email" };
    const laid = lay({ model: "lines" }, PEOPLE, "days.day", false, {
      entity: (at) => (at === order.key ? order : undefined),
    });
    expect(fieldsOf(laid)).not.toContain("orders.email");
  });

  it("link no name that is masked or whose key is", () => {
    const linkOf = (models: typeof PEOPLE) =>
      laying("orders", ["customers.name"], models).at("customers.name")?.link;
    expect(linkOf(PEOPLE)).toMatchObject({ page: CUSTOMER.page });
    expect(
      linkOf(masked("customers", "name", { tags: [tag("sha256")] })),
    ).toBeNull();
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

  it.each([
    [
      "a metric it keeps some rows of, by that metric",
      "safe_divide(left_members | where(members.plan == 'year'), holders)",
      [
        ["left_members_filtered", "Members who left"],
        ["holders", "Members with a plan"],
      ],
    ],
    [
      "a count of its own, by the field it counts and never by a condition's",
      "safe_divide(count(members.id) | where(members.is_test == false), holders)",
      [
        ["id", "Count of Member"],
        ["holders", "Members with a plan"],
      ],
    ],
    [
      "a metric beside the whole of it, so that the two can be told apart",
      "safe_divide(holders | where(members.plan == 'year'), holders)",
      [
        ["holders_filtered", "Members with a plan (filtered)"],
        ["holders", "Members with a plan"],
      ],
    ],
    [
      "two sets of rows of one metric, each with a number",
      "safe_divide(holders | where(members.plan == 'year'), holders | where(members.plan == 'month'))",
      [
        ["holders_filtered", "Members with a plan (filtered 1)"],
        ["holders_filtered_2", "Members with a plan (filtered 2)"],
      ],
    ],
    [
      "a sum that a count goes into, by a field it adds up",
      "safe_divide((count(members.id) | where(members.is_test == false)) + sum(members.guests), holders)",
      [
        ["id", "Member"],
        ["holders", "Members with a plan"],
      ],
    ],
  ])("names a part that is %s", (_what, definition, expected) => {
    const fields = [
      field("id", { label: "Member", primary_key: true }),
      field("is_test", { label: "Is test" }),
      field("plan", { label: "Plan" }),
      field("guests", { label: "Guests" }),
    ];
    const metrics = [
      { name: "churn_rate", label: "Churn rate", definition },
      {
        name: "left_members",
        label: "Members who left",
        definition: "count(members.id) | where(members.is_test == false)",
      },
      {
        name: "holders",
        label: "Members with a plan",
        definition: "count(members.id) | where(members.plan is not null)",
      },
    ];
    const dataset = {
      metrics,
      models: [
        {
          name: "members",
          fields: fields.map((each) => ({ ...each, role: "dimension" })),
        },
      ],
    } as unknown as ShowDataset;
    const plan = planRows(dataset, "churn_rate", new Map([["members", "id"]]));
    if (plan.kind !== "parts") throw new Error("expected a number of parts");
    const named = describeParts(
      plan.parts,
      dataset,
      new Map(fields.map((each) => [`members.${each.name}`, each])),
      { name: "churn_rate", label: "Churn rate", format: null },
    );
    expect(named.map(({ name, label }) => [name, label])).toEqual(expected);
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
