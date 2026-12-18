import { expect, it, vi } from "vitest";
import { close } from "../../test-open";
import { button, notes, open, press, rows, TABLE } from "./test-breakdown";
import { answer, parts, PARTS, served } from "./test-breakdown-client";

vi.mock("../../../api/client", async (importOriginal) =>
  (await import("./test-breakdown-client")).breakdownClient(
    await importOriginal<typeof import("../../../api/client")>(),
  ),
);

it("reads no part before a row is opened, then every row's at once", async () => {
  const { router } = await open();
  expect(rows().map(([name]) => name)).toEqual(["Gym", "Spa"]);
  expect(served.queries).toEqual([]);

  await press("Show Gym by sub kind");
  expect(served.queries).toHaveLength(1);
  expect(served.queries[0]?.dataset).toBe("shop");
  expect(served.queries[0]?.aql).toMatch(
    /^explore \{ dimensions \{ kind: venues\.kind, sub_kind: venues\.sub_kind \} measures \{ visits: visits, members: members, rating: rating \} filters \{ visits\.visited_at /u,
  );
  // The table opens on its first metric, largest first, and so do the parts.
  expect(rows().slice(0, 4)).toEqual([
    ["Gym", "30", "12", "4.5"],
    ["Boxing", "18", "9", "4.8"],
    ["Yoga", "10", "6", "4.1"],
    ["No value", "2", "1", "No value"],
  ]);
  const gym = button("Hide Gym by sub kind");
  expect(gym.ariaExpanded).toBe("true");
  expect(
    document.getElementById(gym.getAttribute("aria-controls") ?? "")?.ariaLabel,
  ).toBe("Gym by sub kind");
  expect(router.state.location.search).toMatchObject({
    "table.0.0.open": "Gym",
  });

  await press("Show Spa by sub kind");
  expect(served.queries).toHaveLength(1);
  await press("Hide Gym by sub kind");
  expect(rows().map(([name]) => name)).toEqual([
    "Gym",
    "Spa",
    "Day",
    expect.stringContaining("Does not add up"),
  ]);
});

it("says which parts overlap and which do not add up, never of a rate", async () => {
  const { router } = await open("?table.0.0.openall=1");
  expect(notes()).toEqual([
    "Parts by sub kind overlap in Members: they can add up to more than Gym.",
    "Does not add up: the parts make 7 in Visits, not 8.",
  ]);
  await press("Hide Gym by sub kind");
  expect(rows().map(([name]) => name)).toEqual([
    "Gym",
    "Spa",
    "Day",
    expect.stringContaining("Does not add up"),
  ]);
  expect(router.state.location.search).toMatchObject({
    "table.0.0.openall": 1,
    "table.0.0.closed": "Gym",
  });
  await press("Close all");
  expect(rows()).toHaveLength(2);
  expect(router.state.location.search).not.toHaveProperty(["table.0.0.closed"]);
});

it("writes a difference the format would hide in whole digits", async () => {
  served.table = answer(
    ["kind", "visits", "members", "rating"],
    [["Gym", "8558.004", 12, 4.5]],
  );
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [
      ["Gym", "Yoga", "8000.001", 6, 4.1],
      ["Gym", "Boxing", "558.001", 9, 4.8],
    ]),
  });
  await open("?table.0.0.open=Gym");
  expect(notes()).toContain(
    "Does not add up: the parts make 8558.002 in Visits, not 8558.004.",
  );
});

it("opens the row with no value on the screen alone, and closes it with the split", async () => {
  served.table = answer(
    ["kind", "visits", "members", "rating"],
    [[null, 2, 1, 4]],
  );
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [[null, "Yoga", 2, 1, 4]]),
  });
  const split = { rows: "venues.kind", button: "Kind", dataset: "shop" };
  const { router } = await open("", {
    ...TABLE,
    splits: [
      { ...split, breakdown: TABLE.breakdown },
      {
        rows: "venues.sub_kind",
        button: "Sub kind",
        dataset: "shop",
        breakdown: { by: "venues.kind", kind: "one" },
      },
    ],
  });
  await press("Show No value by sub kind");
  expect(rows().map(([name]) => name)).toEqual(["No value", "Yoga"]);
  expect(router.state.location.search).toEqual({});
  await press("Sub kind");
  expect(document.querySelector('[aria-expanded="true"]')).toBeNull();
  expect(served.queries).toHaveLength(1);
});

it("never adds up parts where a row has several values", async () => {
  await open("?table.0.0.open=Gym&table.0.0.open=Spa", {
    ...TABLE,
    breakdown: { by: "venues.sub_kind", kind: "several" },
  });
  expect(notes()).toEqual([
    "Parts by sub kind overlap: they can add up to more than Gym.",
  ]);
});

it("shows a part's change, and keeps a part that fell to nothing", async () => {
  served.answer = ({ aql }) => ({
    status: 200,
    // The comparison reads the changing metric alone.
    body: aql.includes("members")
      ? parts().body
      : answer(
          ["kind", "sub_kind", "visits"],
          [
            ["Gym", "Yoga", 5],
            ["Gym", "Boxing", 20],
            ["Gym", "Climbing", 4],
            ["Spa", "Day", 7],
          ],
        ),
  });
  served.comparison = [
    ["Gym", 29],
    ["Spa", 7],
  ];
  await open("?table.0.0.open=Gym", {
    ...TABLE,
    columns: [
      { metric: "visits", dataset: "shop", change: "number" },
      { metric: "members", dataset: "shop" },
    ],
  });
  expect(served.queries).toHaveLength(2);
  const shown = rows().map((cells) => cells.map((cell) => cell.trim()));
  const part = (name: string) => shown.find(([first]) => first === name);
  expect(part("Yoga")?.[2]).toContain("5");
  expect(part("Boxing")?.[2]).toContain("2");
  expect(part("Climbing")?.[1]).toBe("0");
});

it("says why when the parts are more than one read holds, or did not come", async () => {
  served.answer = ({ limit }) => ({
    status: 200,
    body: answer(
      PARTS,
      Array.from({ length: limit }, (_, at) => ["Gym", String(at), 1, 1, 1]),
    ),
  });
  await open("?table.0.0.open=Gym");
  expect(rows()[1]?.[0]).toMatch(/^There are too many parts by sub kind/u);
  expect(document.querySelector(".data-part")).toBeNull();
  close();

  served.answer = () => ({
    status: 503,
    body: { error: "busy", message: "Busy" },
  });
  await open("?table.0.0.open=Gym");
  expect(rows()[1]?.[0]).toContain("These parts are not available right now.");
  served.answer = undefined;
  await press("Try again");
  expect(rows()[1]?.[0]).toBe("Boxing");
});

it("a table without a breakdown has no button to open a row", async () => {
  await open("?table.0.0.open=Gym&table.0.0.openall=1", {
    ...TABLE,
    breakdown: undefined,
  });
  expect(document.querySelector("[aria-expanded]")).toBeNull();
  expect(rows()).toHaveLength(2);
  expect(document.querySelectorAll("tbody")).toHaveLength(1);
  expect(served.queries).toEqual([]);
});
