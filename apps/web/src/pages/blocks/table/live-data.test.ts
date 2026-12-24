import { expect, it } from "vitest";
import {
  liveAnswer,
  liveBatches,
  liveKeys,
  liveShown,
  liveText,
  type LivePart,
} from "./live-data";

const COLUMNS: LivePart["columns"] = {
  units: { type: "integer" },
  cost: { type: "decimal" },
  note: { type: "text" },
  open: { type: "bool" },
  expected: { type: "date" },
  seen: { type: "timestamp" },
};

it("keeps the keys asked and the columns declared", () => {
  const rows = liveAnswer(
    {
      rows: {
        "A-1": { units: 3, secret: "x" },
        "B-9": { units: "not asked, so not read" },
      },
    },
    ["A-1", "A-2", "constructor"],
    COLUMNS,
  );
  expect([...rows.keys()]).toEqual(["A-1"]);
  // A column the row leaves out has nothing said of it, so it is not there.
  expect(Object.fromEntries(rows.get("A-1") ?? [])).toEqual({ units: 3 });
});

it("keeps the app's own null apart from a column it left out", () => {
  const rows = liveAnswer({ rows: { a: { units: null } } }, ["a"], COLUMNS);
  expect(rows.get("a")?.get("units")).toBeNull();
  expect(rows.get("a")?.has("cost")).toBe(false);
});

it("reads an empty text as nothing said", () => {
  const rows = liveAnswer(
    { rows: { a: { note: "", units: "", expected: "" } } },
    ["a"],
    COLUMNS,
  );
  expect([...(rows.get("a") ?? [])]).toEqual([]);
});

it("writes a moment in the reader's own time", () => {
  const moment = "2027-01-08T10:42:00+01:00";
  expect(liveShown(moment, "timestamp")).toBe(
    new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(Date.parse(moment)),
  );
});

it("writes a date in words, with its year only when it is far off", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  expect(liveShown("2027-01-04", "date", now)).toBe("4 Jan");
  expect(liveShown("2028-01-04", "date", now)).toBe("4 Jan 2028");
  expect(liveShown("12", "text", now)).toBe("12");
});

it.each([
  ["units", 3],
  ["cost", 1.5],
  ["cost", "1234567890.000000001"],
  ["open", false],
  ["expected", "2027-01-08"],
  ["seen", "2027-01-08T10:42:00Z"],
  ["seen", "2027-01-08T10:42:00.5+01:00"],
])("takes %s as %s", (name, value) => {
  const rows = liveAnswer({ rows: { a: { [name]: value } } }, ["a"], COLUMNS);
  expect(rows.get("a")?.get(name)).toBe(value);
});

it.each([
  ["units", "3"],
  ["units", 1.5],
  ["units", 2 ** 53],
  ["cost", "1,5"],
  ["cost", true],
  ["note", 3],
  ["note", { html: "<b>x</b>" }],
  ["open", "yes"],
  ["expected", "2027-02-30"],
  ["expected", "08-01-2027"],
  ["seen", "2027-01-08"],
  ["seen", "2027-02-30T10:00:00Z"],
  ["seen", "2027-01-08T10:42:00"],
])("refuses the whole answer for %s as %s", (name, value) => {
  expect(() =>
    liveAnswer(
      { rows: { a: { units: 1 }, b: { [name]: value } } },
      ["a", "b"],
      COLUMNS,
    ),
  ).toThrow();
});

it.each([null, [], "rows", {}, { rows: [] }, { rows: { a: 3 } }])(
  "refuses the shape %j",
  (body) => {
    expect(() => liveAnswer(body, ["a"], COLUMNS)).toThrow();
  },
);

it("asks about each raw key once and never a missing one", () => {
  const rows = [{ k: "a" }, { k: null }, { k: "" }, {}, { k: 7 }, { k: "a" }];
  expect(liveKeys(rows, "k")).toEqual(["7", "a"]);
  // In one order, so sorting the rows asks the app nothing again.
  expect(liveKeys([...rows].reverse(), "k")).toEqual(["7", "a"]);
});

it("cuts a long text and writes a decimal string as it came", () => {
  expect(liveText("x".repeat(201), "text")).toBe(`${"x".repeat(200)}…`);
  expect(liveText("1234567890.000000001", "decimal")).toBe(
    "1234567890.000000001",
  );
  expect(liveText(true, "bool")).toBe("Yes");
});

it("puts no more than 200 keys in one request", () => {
  const keys = Array.from({ length: 401 }, (_, at) => String(at));
  expect(liveBatches(keys).map((batch) => batch.length)).toEqual([200, 200, 1]);
  expect(liveBatches(keys).flat()).toEqual(keys);
  expect(liveBatches([])).toEqual([]);
});

it("holds a number and a time to 64 characters", () => {
  const columns = {
    total: { type: "decimal" as const },
    at: { type: "timestamp" as const },
  };
  for (const row of [
    { total: "1".repeat(65) },
    { total: 1e308 },
    { at: `2026-12-23T10:00:00.${"1".repeat(64)}Z` },
  ])
    expect(() => liveAnswer({ rows: { a: row } }, ["a"], columns)).toThrow();
});
