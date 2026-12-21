import type { QueryAnswer } from "./query.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { resultWriterSlots } from "./page-read-lanes.js";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import { person } from "../../test/catalog-fixture.js";

let fixture: Awaited<ReturnType<typeof alertFixture>>;
beforeAll(async () => {
  fixture = await alertFixture();
}, 180_000);
afterAll(async () => {
  await fixture.close();
});
it("evaluates real grouped data through the same query service as the viewer", async () => {
  const principal = person(["viewer"]);
  const result = await fixture.service.evaluate(
    principal,
    [RULE.name],
    new Date("2026-10-13T12:00:00Z"),
  );
  expect(result[0]?.period).toEqual({ start: "2026-10-05", end: "2026-10-12" });
  const direct = await fixture.queries.queryDataset(principal, {
    dataset: RULE.metric.dataset,
    aql: "explore { dimensions { group_0: fct_orders_base__orders.channel } measures { value: total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-05, dim_ecommerce_high_level__dates.calendar_date < @2026-10-12 } }",
    page_size: 1000,
  });
  const previous = await fixture.queries.queryDataset(principal, {
    dataset: RULE.metric.dataset,
    aql: "explore { dimensions { group_0: fct_orders_base__orders.channel } measures { value: total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-09-28, dim_ecommerce_high_level__dates.calendar_date < @2026-10-05 } }",
    page_size: 1000,
  });
  const currentByChannel = byChannel(direct);
  const baseByChannel = byChannel(previous);
  // The sample has referral sales only in the base week. Their absence is not a fall to zero.
  expect(currentByChannel.has("referral")).toBe(false);
  expect(baseByChannel.has("referral")).toBe(true);
  const channels = [
    ...new Set([...currentByChannel.keys(), ...baseByChannel.keys()]),
  ].sort((left, right) => left.localeCompare(right));
  expect(
    result[0]?.groups.map((group) => [
      group.by["fct_orders_base__orders.channel"],
      group.value,
      group.compared,
    ]),
  ).toEqual(
    channels.map((channel) => [
      channel,
      currentByChannel.get(channel) ?? null,
      baseByChannel.get(channel) ?? null,
    ]),
  );
  expect(
    result[0]?.groups.find(
      (group) => group.by["fct_orders_base__orders.channel"] === "referral",
    ),
  ).toMatchObject({
    value: null,
    compared: baseByChannel.get("referral"),
    change: null,
    triggered: false,
  });
  for (const group of result[0]?.groups ?? []) {
    const comparable =
      group.value !== null &&
      group.compared !== null &&
      Number(group.compared) !== 0;
    expect(group.triggered).toBe(comparable);
    if (!comparable) expect(group.change).toBeNull();
  }
});

it("runs an alerts block's value queries within its page read's result writer slots", async () => {
  const slots = resultWriterSlots();
  const asked = vi.spyOn(fixture.queries, "queryPageDataset");
  try {
    const read = randomUUID();
    await fixture.service.evaluateInRead(person(["viewer"]), [RULE.name], {
      requestId: read,
      place: { rank: 0, read },
      resultWriters: slots,
    });
    expect(asked).toHaveBeenCalled();
    for (const [, , options] of asked.mock.calls)
      expect(options.resultWriters).toBe(slots);
  } finally {
    asked.mockRestore();
  }
});

function byChannel(answer: QueryAnswer) {
  return new Map(
    answer.result.records.map(([channel, value]) => {
      if (typeof channel !== "string")
        throw new Error("The sample channel is not text");
      return [channel, value];
    }),
  );
}

it("keeps an actual query's NaN value absent and never triggers", async () => {
  const undefinedValue = fixture.withAuthorizer(
    undefined,
    [{ ...RULE, by: [], when: { above: 0 } }],
    "0.0 / 0.0",
  );
  const result = await undefinedValue.service.evaluate(
    person(["viewer"]),
    [RULE.name],
    NOW,
  );
  expect(undefinedValue.cells).toContain("NaN");
  expect(result[0]?.groups).toEqual([
    { by: {}, value: null, compared: null, change: null, triggered: false },
  ]);
});
it("returns the declared condition and catalog number format for the block", async () => {
  const result = await fixture.service.evaluate(
    person(["viewer"]),
    [RULE.name],
    NOW,
  );
  expect(result[0]).toMatchObject({ when: RULE.when, format: "[$€]#,##0.00" });
});

it("keeps the groups of a breakdown whose values are masked to null, skip_empty or not", async () => {
  const asked = vi.spyOn(fixture.queries, "queryPageDataset");
  const original = fixture.queries.queryPageDataset?.bind(fixture.queries);
  asked.mockImplementation(async (...args) => {
    const answer = await original?.(...args);
    if (answer === undefined) throw new Error("No answer");
    const column = answer.result.fields.indexOf("group_0");
    return {
      ...answer,
      result: {
        ...answer.result,
        records: answer.result.records.map((row) =>
          row.map((cell, index) => (index === column ? null : cell)),
        ),
      },
      masked_fields: [{ field: "group_0", tag: "pii", mask: "null" as const }],
    };
  });
  try {
    const groups = async (skip_empty: boolean) =>
      (
        await fixture
          .withAuthorizer(undefined, [{ ...RULE, skip_empty }])
          .service.evaluate(person(["viewer"]), [RULE.name], NOW)
      )[0]?.groups ?? [];
    const kept = await groups(false);
    expect(kept.length).toBeGreaterThan(0);
    expect(await groups(true)).toEqual(kept);
  } finally {
    asked.mockRestore();
  }
});
