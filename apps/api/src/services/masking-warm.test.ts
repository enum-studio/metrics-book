import { expect, it } from "vitest";
import { keepTagCatalogsWarm } from "./masking-warm.js";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("reads the recent datasets at start, then the kept ones, and backs off on failure", async () => {
  const calls: (readonly string[] | undefined)[] = [];
  const reports: unknown[] = [];
  let failing = false;
  const keeper = keepTagCatalogsWarm(
    {
      warmTagCatalogs: (datasets) => {
        calls.push(datasets);
        return failing
          ? Promise.reject(new Error("database down"))
          : Promise.resolve(datasets?.length ?? 0);
      },
    },
    ["orders", "customers"],
    (error) => reports.push(error),
    5,
  );
  await keeper.ready;
  // Ready once the start read ends, so the first reader finds them kept.
  expect(calls).toEqual([["orders", "customers"]]);
  await tick(30);
  // Later checks re-read what the cache keeps, under the runs then in force.
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.slice(1).every((datasets) => datasets === undefined)).toBe(true);

  failing = true;
  const before = calls.length;
  await tick(60);
  // Each failure is reported, and the waits double: 10, 20, 40 ms.
  expect(reports.length).toBeGreaterThan(0);
  expect(calls.length - before).toBeLessThanOrEqual(4);
  await keeper.stop();
  const stopped = calls.length;
  await tick(100);
  expect(calls.length).toBe(stopped);
});

it("keeps going when the report itself fails", async () => {
  let calls = 0;
  const keeper = keepTagCatalogsWarm(
    {
      warmTagCatalogs: () => {
        calls += 1;
        return Promise.reject(new Error("down"));
      },
    },
    [],
    () => {
      throw new Error("logger down");
    },
    1,
  );
  await keeper.ready;
  await tick(20);
  expect(calls).toBeGreaterThan(1);
  await keeper.stop();
});
