import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { calledBy, RowName } from "./row-name";

const text = (name: Parameters<typeof RowName>[0]["name"]) =>
  renderToStaticMarkup(<RowName name={name} entityKey="PO-1042" />).replace(
    /<[^>]*>/g,
    "",
  );

it("says that a key with no row yet is not in our data", () => {
  expect(text({ text: null, hidden: false, not_in_data: true })).toBe(
    "PO-1042 Not in our data yet, so check the number",
  );
});

it("shows the key alone where nothing names a row that is there", () => {
  expect(text({ text: null, hidden: false })).toBe("PO-1042");
});

it("gives the name without its key to who puts the key elsewhere", () => {
  const name = { text: "Red mug", hidden: false };
  expect(
    renderToStaticMarkup(<RowName name={name} entityKey="PO-1042" alone />),
  ).toContain("<bdi>Red mug</bdi></span>");
  expect(calledBy(name, "PO-1042")).toBe("Red mug");
  expect(
    calledBy({ text: "PO-1042", hidden: false }, "PO-1042"),
  ).toBeUndefined();
  expect(calledBy({ text: null, hidden: true }, "PO-1042")).toBeUndefined();
  expect(
    calledBy({ text: null, hidden: false, not_in_data: true }, "PO-1042"),
  ).toBeUndefined();
});
