import { afterEach, expect, it, vi } from "vitest";
import {
  calendarDate,
  dateWords,
  dayHeading,
  fullMoment,
  localDay,
  momentWords,
  periodLabel,
} from "./dates";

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
it("writes a moment in a sentence by the reader's own clock", () => {
  vi.stubEnv("TZ", "Europe/Copenhagen");
  const now = new Date("2026-12-24T09:00:00Z");
  expect(momentWords("2026-12-24T08:05:00Z", now)).toBe("today at 09:05");
  expect(momentWords("2026-12-23T22:59:00Z", now)).toBe("yesterday at 23:59");
  expect(momentWords("2026-12-23T23:01:00Z", now)).toBe("today at 00:01");
  expect(momentWords("2026-11-02T13:05:00Z", now)).toBe(
    "on 2 Nov 2026 at 14:05",
  );
  expect(fullMoment("2026-11-02T13:05:00Z")).toBe("2 Nov 2026, 14:05 CET");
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

it("writes groups on the first of each month as months and other dates as days", () => {
  const months = dateWords(["2026-01-01", "2026-02-01", "", null], {
    groups: true,
  });
  expect(months?.("2026-01-01")).toBe("Jan 2026");
  expect(months?.("")).toBe("");
  // One day that is not the 1st makes it a column of days.
  const days = dateWords(["2026-09-07", "2026-10-01"], { groups: true });
  expect(days?.("2026-09-07")).toBe("7 Sept 2026");
  expect(days?.("2026-10-01")).toBe("1 Oct 2026");
});

it("writes one group alone, and a fact about a row, as whole dates", () => {
  const one = dateWords(["2026-12-01", "2026-12-01"], { groups: true });
  expect(one?.("2026-12-01")).toBe("1 Dec 2026");
  const starts = dateWords(["2026-06-01", "2026-07-01"], { groups: false });
  expect(starts?.("2026-06-01")).toBe("1 Jun 2026");
});

it.each([
  [["Retail", "Brand"]],
  [["2026-01-01", "Retail"]],
  [["2026-01-01T10:00:00Z"]],
  [[]],
  [["", null]],
])("leaves %j as it is", (values) => {
  expect(dateWords(values, { groups: true })).toBeNull();
});
