import { afterEach, expect, it, vi } from "vitest";
import { calendarDate, dayHeading, localDay, periodLabel } from "./dates";

afterEach(() => vi.unstubAllEnvs());
it("groups timestamps by local calendar day across UTC midnight and the daylight saving change", () => {
  vi.stubEnv("TZ", "America/New_York");
  const now = new Date("2026-11-02T04:30:00Z");
  expect(localDay("2026-11-02T00:30:00Z")).toBe("2026-11-01");
  expect(localDay("2026-11-02T00:30:00Z")).toBe(localDay(now));
  expect(dayHeading("2026-11-02T00:30:00Z", now)).toBe("Today");
  expect(dayHeading("2026-10-31T23:30:00Z", now)).toBe("Yesterday");
  expect(dayHeading("2026-10-24T12:00:00Z", now)).toBe("24 Oct 2026");
  expect(calendarDate("2026-11-16")).toBe("16 Nov 2026");
});
it.each([
  ["2026-10-01", "2026-11-01", "October 2026"],
  ["2026-11-16", "2026-11-23", "16 to 22 Nov 2026"],
  ["2026-10-28", "2026-11-04", "28 Oct to 3 Nov 2026"],
  ["2026-12-28", "2027-01-04", "28 Dec 2026 to 3 Jan 2027"],
  ["2026-11-16", "2026-11-17", "16 Nov 2026"],
])("formats the calendar period %s to %s", (start, end, expected) => {
  expect(periodLabel({ start, end })).toBe(expected);
});

it.each([
  ["day", "2025-12-29T18:00:00Z", "29 Dec 2025"],
  ["week", "2025-12-29", "29 Dec 2025"],
  ["month", "2025-12-01", "Dec 2025"],
  ["quarter", "2025-10-01", "Q4 2025"],
  ["year", "2025-01-01T00:00:00Z", "2025"],
] as const)(
  "formats semantic date ticks at %s grain",
  (grain, value, expected) => {
    expect(calendarDate(value, grain)).toBe(expected);
  },
);
