import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import {
  budgetBatchFixture,
  budgetRefusal,
} from "../../test/budget-batches.js";

const fixture = budgetBatchFixture();
beforeAll(() => fixture.setup());
afterAll(() => fixture.close());
const run = (items: unknown[], dryRun = false, request = randomUUID()) =>
  fixture.service.run(
    fixture.principal(),
    request,
    "set_budget",
    { items },
    dryRun,
  );

it("commits every item with its own Cerbos decision and transactional record audit", async () => {
  fixture.decisions.length = 0;
  const request = randomUUID();
  const answer = await run(
    [
      fixture.item("12345678901234567890.12", "01", fixture.sales, {
        country: "DK",
      }),
      fixture.item("200.00", "01", fixture.sales, { country: "SE" }),
    ],
    false,
    request,
  );
  expect(answer.counts).toEqual({ new: 2, changed: 0, unchanged: 0, total: 2 });
  expect(answer.changes?.map((item) => item.new)).toEqual([
    "12345678901234567890.12",
    "200.00",
  ]);
  expect(fixture.decisions).toEqual([fixture.sales, fixture.sales]);
  const audits = (await fixture.audits(request)).filter(
    (row) => row.resource_kind === "record",
  );
  expect(audits).toHaveLength(2);
  expect(audits.every((row) => row.decision === "allow")).toBe(true);
  const [stored] = await fixture.store.currentByAttachment(
    "budget",
    fixture.sales,
    fixture.item().attach_from,
    fixture.item().attach_to,
    { narrow: { country: "DK" } },
  );
  expect(stored?.fields.value).toBe("12345678901234567890.12");
});

it("versions an existing period and treats an equal decimal as unchanged", async () => {
  const first = await run([fixture.item("120.00", "02")]);
  const second = await run([fixture.item("118.00", "02")]);
  const request = randomUUID();
  const third = await run([fixture.item("118.0", "02")], false, request);
  expect(second.changes?.[0]).toMatchObject({
    id: first.changes?.[0]?.id,
    version: 2,
    old: "120.00",
    new: "118.00",
    change: "changed",
  });
  expect(third.changes?.[0]).toMatchObject({
    id: first.changes?.[0]?.id,
    version: 2,
    old: "118.00",
    change: "unchanged",
  });
  expect(third.counts?.unchanged).toBe(1);
  expect(
    (await fixture.audits(request)).filter(
      (row) => row.resource_kind === "record",
    ),
  ).toEqual([
    expect.objectContaining({
      decision: "allow",
      status: "unchanged",
      after: expect.objectContaining({ version: 2 }) as unknown,
    }) as unknown,
  ]);
});

it("rolls back every preceding item when PostgreSQL refuses an item's scale", async () => {
  const before = await fixture.count();
  const request = randomUUID();
  const error = await budgetRefusal(
    run(
      [fixture.item("10", "03"), fixture.item("1.123", "04")],
      false,
      request,
    ),
  );
  expect(error).toMatchObject({
    code: "records.field_scale",
    field: "items[1].value",
    value: "1.123",
  });
  expect(error.rule).toBeTruthy();
  expect(error.suggestion).toBeTruthy();
  expect(await fixture.count()).toBe(before);
  expect(
    (await fixture.audits(request)).some(
      (row) => row.decision === "deny" && row.status === error.code,
    ),
  ).toBe(true);
});

it("validates the combined dry run and rolls back its writes and versions", async () => {
  const before = await fixture.count();
  const answer = await run(
    [fixture.item("999", "02"), fixture.item("10", "03")],
    true,
  );
  expect(answer.status).toBe("dry_run");
  expect(
    answer.changes?.map((item) => [item.old, item.new, item.change]),
  ).toEqual([
    ["118.00", "999", "changed"],
    [null, "10", "new"],
  ]);
  expect(await fixture.count()).toBe(before);
  const [stored] = await fixture.store.currentByAttachment(
    "budget",
    fixture.sales,
    fixture.item("", "02").attach_from,
    fixture.item("", "02").attach_to,
  );
  expect(stored?.version).toBe(2);
  expect(stored?.fields.value).toBe("118.00");
  const conflict = await budgetRefusal(
    run(
      [
        fixture.item("1", "03"),
        fixture.item("2", "03", fixture.sales, { country: "DK" }),
      ],
      true,
    ),
  );
  expect(conflict.code).toBe("records.split_and_total");
  expect(await fixture.count()).toBe(before);
});

it("refuses an empty or oversized batch with a stable measured limit", async () => {
  for (const items of [[], Array.from({ length: 401 }, () => fixture.item())]) {
    const error = await budgetRefusal(run(items));
    expect(error).toMatchObject({
      code: "actions.batch_size",
      field: "items",
      value: items.length,
    });
    expect(error.rule).toBeTruthy();
    expect(error.suggestion).toBeTruthy();
  }
});

it("serializes concurrent sets of the same target without extra versions", async () => {
  const items = [fixture.item("80.00", "06")];
  const answers = await Promise.all([run(items), run(items)]);
  expect(answers.map((answer) => answer.changes?.[0]?.change).sort()).toEqual([
    "new",
    "unchanged",
  ]);
  expect(new Set(answers.map((answer) => answer.changes?.[0]?.id)).size).toBe(
    1,
  );
  expect(answers.every((answer) => answer.changes?.[0]?.version === 1)).toBe(
    true,
  );
});

it("retains an existing record's comment when setting its value", async () => {
  const target = fixture.item("25", "05");
  const { fields, ...attachment } = target;
  const first = await fixture.store.createRecord(
    fixture.principal(),
    randomUUID(),
    "budget",
    attachment,
    { ...fields, value: "25", comment: "Seasonal campaign" },
  );
  const changed = await run([fixture.item("30", "05")]);
  expect(changed.changes?.[0]).toMatchObject({
    id: first.id,
    version: 2,
    change: "changed",
  });
  const [stored] = await fixture.store.currentByAttachment(
    "budget",
    fixture.sales,
    target.attach_from,
    target.attach_to,
  );
  expect(stored?.fields).toEqual({ value: "30", comment: "Seasonal campaign" });
});

it("holds the action's value limits against the exact decimal", async () => {
  const value = fixture.actions[0]?.fields[0];
  if (value === undefined) throw new Error("set_budget declares no value");
  Object.assign(value, { min: 0, max: 100 });
  onTestFinished(() => {
    delete value.min;
    delete value.max;
  });
  const before = await fixture.count();
  // The first is 100 as a float.
  for (const over of ["100.000000000000000000001", "-0.01"])
    expect(await budgetRefusal(run([fixture.item(over, "07")]))).toMatchObject({
      code: "records.field_out_of_range",
      field: "items[0].value",
      value: over,
    });
  expect(await fixture.count()).toBe(before);
  const taken = await run([fixture.item("100.00", "07")], true);
  expect(taken.status).toBe("dry_run");
});

it("names the malformed item's index before writing any item", async () => {
  const before = await fixture.count();
  const error = await budgetRefusal(
    run([
      fixture.item("10", "07"),
      { ...fixture.item("10", "08"), fields: { value: 10 } },
    ]),
  );
  expect(error).toMatchObject({ code: "invalid_body", field: "items[1].body" });
  expect(await fixture.count()).toBe(before);
});

it("keeps exact decimal strings on single creates and record-id edits", async () => {
  const target = fixture.item("12345678901234567890.12", "09");
  const created = await fixture.service.run(
    fixture.principal(),
    randomUUID(),
    "set_budget",
    target,
    false,
  );
  expect(created.record?.version).toBe(1);
  const unchanged = await fixture.service.run(
    fixture.principal(),
    randomUUID(),
    "set_budget",
    target,
    false,
  );
  expect(unchanged.record).toEqual(created.record);
  const updated = await fixture.service.run(
    fixture.principal(),
    randomUUID(),
    "set_budget",
    {
      record_id: created.record?.id,
      fields: { value: "12345678901234567890.13" },
    },
    false,
  );
  expect(updated.record).toEqual({ id: created.record?.id, version: 2 });
  const [stored] = await fixture.store.currentByAttachment(
    "budget",
    fixture.sales,
    target.attach_from,
    target.attach_to,
  );
  expect(stored?.fields.value).toBe("12345678901234567890.13");
  for (const body of [
    { ...target, fields: { value: Number("12345678901234567890.12") } },
    {
      record_id: updated.record?.id,
      fields: { value: Number("12345678901234567890.12") },
    },
  ]) {
    const error = await budgetRefusal(
      fixture.service.run(
        fixture.principal(),
        randomUUID(),
        "set_budget",
        body,
        false,
      ),
    );
    expect(error).toMatchObject({ code: "records.field_type", field: "value" });
  }
  const [preserved] = await fixture.store.currentByAttachment(
    "budget",
    fixture.sales,
    target.attach_from,
    target.attach_to,
  );
  expect(preserved).toMatchObject({
    version: 2,
    fields: { value: "12345678901234567890.13" },
  });
});
