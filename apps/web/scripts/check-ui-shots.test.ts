import { expect, it } from "vitest";
import {
  cardOverflows,
  declaredDimensions,
  shotFileProblems,
} from "./check-ui-shots";

it("counts the planned phone states", () => {
  const planned = new Set([
    "overview.png",
    "overview-sheet.png",
    "overview-dropdown.png",
    "entity.png",
    "entity-sheet.png",
  ]);
  expect(shotFileProblems(planned, [...planned])).toEqual([]);
});

it("requires the dimensions in the page answer even when the screen has lost them", () => {
  const shell = {
    filters: [
      { name: "period", kind: "period" },
      { name: "channel", kind: "dimension" },
    ],
  };
  expect(declaredDimensions(shell, { filters: ["period", "channel"] })).toEqual(
    ["channel"],
  );
  expect(declaredDimensions(shell, { filters: ["period"] })).toEqual([]);
});

it.each(["overview-dropdown.png", "entity-sheet.png"])(
  "refuses a missing %s even when an unrelated file keeps the count unchanged",
  (missing) => {
    const planned = new Set(["overview-dropdown.png", "entity-sheet.png"]);
    const actual = [...planned]
      .filter((file) => file !== missing)
      .concat("unrelated.png");
    expect(shotFileProblems(planned, actual)).toContain(
      `Missing screenshot: ${missing}`,
    );
    expect(shotFileProblems(planned, actual)).toContain(
      "Unexpected screenshot: unrelated.png",
    );
  },
);

it("names what ends past its area card", () => {
  const card = { name: "sales", right: 300 };
  expect(
    cardOverflows([{ ...card, inner: [{ text: "€1", right: 301 }] }]),
  ).toEqual([]);
  expect(
    cardOverflows([{ ...card, inner: [{ text: "€1,081,131", right: 320 }] }]),
  ).toEqual(['area card sales: "€1,081,131" ends 20px past the card']);
});
