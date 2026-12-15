import { expect, it } from "vitest";
import {
  dateTime,
  duration,
  bytes,
  money,
  measured,
  readableRule,
} from "./format";
it("formats dates, durations, bytes and micro-dollars consistently", () => {
  expect(dateTime("2026-11-02T19:33:00Z")).toBe("2 Nov 2026, 19:33");
  expect(duration(29400)).toBe("29.4 s");
  expect(duration(610)).toBe("610 ms");
  expect(duration(466_700)).toBe("7 min 47 s");
  expect(duration(120_000)).toBe("2 min");
  expect(duration(5_400_000)).toBe("1 h 30 min");
  expect(bytes(241123328)).toBe("230 MiB");
  expect(money(5000000)).toBe("$5.00");
});
it("labels readable Doctor evidence and formats only raw unit limits in rules", () => {
  expect(
    measured({
      field: "schedule.chain",
      value: "2026-11-02T19:33:00Z",
      rule: "Latest work must pass.",
    }),
  ).toBe("2 Nov 2026, 19:33");
  expect(
    measured({ field: "anfra", value: true, rule: "Must be healthy." }),
  ).toBe("Healthy");
  expect(
    measured({
      field: "memory",
      value: 241123328,
      rule: "Must be <= 2000000000 bytes.",
    }),
  ).toBe("230 MiB");
  expect(
    measured({
      field: "embedding",
      value: 0,
      rule: "Must be <= 5000000 micro_usd.",
    }),
  ).toBe("$0.00 of $5.00");
  expect(readableRule("Must be <= 2000000000 bytes.")).toBe(
    "Must be <= 1.9 GiB.",
  );
  expect(readableRule("Must be <= 5000000 micro_usd.")).toBe(
    "Must be <= $5.00.",
  );
  expect(readableRule("Query windows may be quiet.")).toBe(
    "Query windows may be quiet.",
  );
});

it("formats Doctor duration limits as readable hours and minutes", () => {
  expect(readableRule("Must be <= 86400000 ms.")).toBe("Must be <= 24 h.");
  expect(readableRule("Must be <= 300000 ms.")).toBe("Must be <= 5 min.");
});

it("labels measured host inventory evidence as fresh", () => {
  expect(
    measured({
      field: "host_inventory",
      value: null,
      rule: "Must be fresh.",
      evidence: "measured",
    }),
  ).toBe("Fresh");
});
