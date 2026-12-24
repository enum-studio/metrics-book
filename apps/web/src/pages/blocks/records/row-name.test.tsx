import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { RowName } from "./row-name";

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
