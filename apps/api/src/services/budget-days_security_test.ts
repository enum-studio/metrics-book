import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  budgetBatchFixture,
  budgetRefusal,
} from "../../test/budget-batches.js";

// A period has one grain, and a month set by day has every day. Postgres
// decides both when the transaction commits, so no route can leave a gap that
// reads as a target of nothing, or a month counted beside its own days.

const fixture = budgetBatchFixture();
beforeAll(() => fixture.setup());
afterAll(() => fixture.close());

const run = (body: unknown, dryRun = false, request: string = randomUUID()) =>
  fixture.service.run(fixture.principal(), request, "set_budget", body, dryRun);

/** The live budgets of the metric that meet the month, by grain and start. */
async function live(month: string, metric = fixture.sales) {
  const { attach_from, attach_to } = fixture.item("0", month);
  const { rows } = await fixture.owner.query<{
    id: string;
    grain: string;
    day: string;
    value: string;
    narrow: Record<string, string>;
  }>(
    `select r.id, r.attach_grain as grain, to_char(r.attach_from,'YYYY-MM-DD') as day,
      v.fields->>'value' as value, r.narrow
    from record r cross join lateral (select hidden,fields from record_version where record_id=r.id order by version desc limit 1) v
    where r.attach_metric=$1 and not v.hidden and r.attach_from<=$3 and r.attach_to>=$2
    order by r.attach_from, r.narrow::text`,
    [metric, attach_from, attach_to],
  );
  return rows;
}

it("refuses a month with a missing day, names the day and writes nothing", async () => {
  const items = fixture.days("01").filter((_, index) => index !== 13);
  for (const dryRun of [true, false]) {
    const error = await budgetRefusal(run({ items }, dryRun));
    expect(error).toMatchObject({
      status: 409,
      code: "records.days_incomplete",
      field: "attach_from",
      value: `${items[0]?.attach_from.slice(0, 8) ?? ""}14`,
    });
    expect(error.rule).toContain("30 of 31");
    expect(error.suggestion).toContain("every day");
  }
  expect(await live("01")).toEqual([]);
});

it("refuses a single day, on every route that writes one", async () => {
  const [day] = fixture.days("01");
  if (day === undefined) throw new Error("No day");
  for (const body of [day, { items: [day] }])
    for (const dryRun of [true, false])
      expect((await budgetRefusal(run(body, dryRun))).code).toBe(
        "records.days_incomplete",
      );
  // The api's own database role, with no api in front.
  const principal = fixture.principal();
  const { fields, ...target } = day;
  const error: unknown = await fixture.api
    .query(
      "select record_budget_set('person',$1,$2,'browser',null,'session',$3,$4,'allow','create','budget',null,$5,$6,$7)",
      [
        principal.id,
        principal.roles,
        principal.connection?.id,
        randomUUID(),
        JSON.stringify(target),
        JSON.stringify(fields),
        JSON.stringify({
          owners_from: ["budget"],
          metric: fixture.sales,
          metric_tags: ["budget:finance"],
          matched_roles: ["finance_budget_owner"],
        }),
      ],
    )
    .then(
      () => null,
      (cause: unknown) => cause,
    );
  expect(error).toMatchObject({ code: "MBR01" });
  expect(await live("01")).toEqual([]);
});

it("sets every day, changes one, and refuses to hide one", async () => {
  await run({ items: fixture.days("02") });
  const held = await live("02");
  expect(held.length).toBeGreaterThanOrEqual(28);
  const changed = await run({
    items: fixture
      .days("02")
      .slice(9, 10)
      .map((item) => ({
        ...item,
        fields: { value: "250.50" },
      })),
  });
  expect(changed.counts).toMatchObject({ changed: 1, total: 1 });
  const id = held[0]?.id ?? "";
  for (const dryRun of [true, false])
    expect(
      (await budgetRefusal(run({ record_id: id, hide: true }, dryRun))).code,
    ).toBe("records.days_incomplete");
  expect(await live("02")).toHaveLength(held.length);
});

it("replaces a month with its days in one write, and the days with a month again", async () => {
  await run({ items: [fixture.item("900000", "03")] });
  const days = fixture.days("03", (day) => (day === 10 ? "60000" : "29000"));

  const refused = await budgetRefusal(run({ items: days }));
  expect(refused).toMatchObject({ code: "records.period_overlaps" });
  expect(refused.suggestion).toContain("replace: true");

  const preview = await run({ items: days, replace: true }, true);
  expect(preview.replaced).toEqual([
    expect.objectContaining({ attach_grain: "month", value: "900000" }),
  ]);
  expect((await live("03")).map((row) => row.grain)).toEqual(["month"]);

  const request = randomUUID();
  const answer = await run({ items: days, replace: true }, false, request);
  expect(answer.counts).toMatchObject({ new: 31, total: 31 });
  const held = await live("03");
  expect(held).toHaveLength(31);
  expect(new Set(held.map((row) => row.grain))).toEqual(new Set(["day"]));
  expect(
    (await fixture.audits(request)).filter(
      (row) => row.resource_kind === "record" && row.decision === "allow",
    ),
  ).toHaveLength(32);

  const back = await run({
    items: [fixture.item("950000", "03")],
    replace: true,
  });
  expect(back.replaced).toHaveLength(31);
  expect(await live("03")).toEqual([
    expect.objectContaining({ grain: "month", value: "950000" }),
  ]);
});

it("keeps the month when a replacing write is refused", async () => {
  await run({ items: [fixture.item("300", "04")] });
  const before = await live("04");
  const error = await budgetRefusal(
    run({ items: fixture.days("04").slice(0, 20), replace: true }),
  );
  expect(error.code).toBe("records.replace_uncovered");
  expect(error.value).toBe(before[0]?.id);
  expect(await live("04")).toEqual(before);
});

it("refuses days that would drop the rest of a quarter", async () => {
  const month = fixture.item("0", "07");
  const year = month.attach_from.slice(0, 4);
  await run({
    items: [
      {
        ...month,
        attach_grain: "quarter",
        attach_to: `${year}-09-30`,
        fields: { value: "900" },
      },
    ],
  });
  const error = await budgetRefusal(
    run({ items: fixture.days("07"), replace: true }),
  );
  expect(error).toMatchObject({
    code: "records.replace_uncovered",
    field: "replace",
  });
  expect(error.rule).toContain("quarter");
  expect((await live("07")).map((row) => row.grain)).toEqual(["quarter"]);
  // Its three months cover it whole.
  await run({
    items: ["07", "08", "09"].map((each) => fixture.item("300", each)),
    replace: true,
  });
  expect((await live("08")).map((row) => row.grain)).toEqual(["month"]);
});

it("keeps every split value complete, and names no value it replaces", async () => {
  const split = (value: string) => ({ country: value });
  await run({
    items: ["DK", "SE"].map((value) =>
      fixture.item("310", "05", fixture.sales, split(value)),
    ),
  });
  const error = await budgetRefusal(
    run({
      items: fixture.days("05", undefined, split("DK")),
      replace: true,
    }),
  );
  expect(error.code).toBe("records.replace_uncovered");
  // The caller never named SE, so the refusal names neither it nor its record.
  const hidden = (await live("05")).find(
    (row) => row.narrow["country"] === "SE",
  );
  expect(hidden).toBeDefined();
  expect(error.value).toBeNull();
  for (const secret of ["SE", hidden?.id ?? "", hidden?.day ?? ""])
    expect(JSON.stringify([error.rule, error.suggestion])).not.toContain(
      secret,
    );
  const both = ["DK", "SE"].flatMap((value) =>
    fixture.days("05", undefined, split(value)),
  );
  expect(
    (await budgetRefusal(run({ items: both.slice(0, -1), replace: true })))
      .code,
  ).toBe("records.replace_uncovered");
  await run({ items: both, replace: true });
  expect(await live("05")).toHaveLength(62);
  // A total never replaces values: the level is another choice.
  expect(
    (
      await budgetRefusal(
        run({ items: [fixture.item("620", "05")], replace: true }),
      )
    ).code,
  ).toBe("records.split_and_total");
});

it("asks Cerbos for each replaced record and replaces nothing for another team", async () => {
  // Finance sets sales; marketing's spend is not theirs to replace.
  const admin = { ...fixture.principal(), roles: ["admin"] };
  await fixture.service.run(
    admin,
    randomUUID(),
    "set_budget",
    { items: [fixture.item("500", "06", fixture.spend)] },
    false,
  );
  const request = randomUUID();
  const error = await budgetRefusal(
    run(
      {
        items: fixture.days("06", undefined, undefined, fixture.spend),
        replace: true,
      },
      false,
      request,
    ),
  );
  expect(error.status).toBe(403);
  expect((await live("06", fixture.spend)).map((row) => row.grain)).toEqual([
    "month",
  ]);
  expect(
    (await fixture.audits(request)).some(
      (row) => row.resource_kind === "record_type" && row.decision === "deny",
    ),
  ).toBe(true);
});

it("refuses another team before it looks up what a write would replace", async () => {
  // Days that cover June in part would name June's record: only its owner may
  // learn it is there, and the denied write is audited like any other.
  const request = randomUUID();
  const error = await budgetRefusal(
    run(
      {
        items: [
          ...fixture.days("06"),
          ...fixture
            .days("06", undefined, undefined, fixture.spend)
            .slice(0, 3),
        ],
        replace: true,
      },
      false,
      request,
    ),
  );
  expect([error.status, error.code]).toEqual([403, "forbidden"]);
  const [held] = await live("06", fixture.spend);
  expect(held).toBeDefined();
  expect(JSON.stringify(error)).not.toContain(held?.id ?? "");
  expect(await live("06")).toEqual([]);
  expect(
    (await fixture.audits(request)).filter(
      (row) => row.resource_kind === "record_type" && row.decision === "deny",
    ),
  ).toHaveLength(1);
});

it("locks the metric before the record, so a hide and a batch never stop each other", async () => {
  await run({
    items: fixture.days("08", undefined, undefined, fixture.sales),
    replace: true,
  });
  const held = await live("08");
  const outcomes = await Promise.allSettled([
    ...held
      .slice(0, 4)
      .map((row) => run({ record_id: row.id, fields: { value: "12" } })),
    run({ items: fixture.days("08", () => "13") }),
    run({ items: [...fixture.days("08", () => "14")].reverse() }),
  ]);
  for (const each of outcomes)
    if (each.status === "rejected") throw each.reason;
  expect(await live("08")).toHaveLength(31);
});

it("lets two writers at once leave a month whole", async () => {
  await run({ items: [fixture.item("310", "12")] });
  const outcomes = await Promise.allSettled([
    run({ items: fixture.days("12", () => "11"), replace: true }),
    run({ items: [fixture.item("999", "12")], replace: true }),
  ]);
  expect(outcomes.some((each) => each.status === "fulfilled")).toBe(true);
  const grains = (await live("12")).map((row) => row.grain);
  expect([1, 31]).toContain(grains.length);
  expect(new Set(grains).size).toBe(1);
});
