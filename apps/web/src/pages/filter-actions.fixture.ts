import { STANDARD_LAYOUT } from "./test-layouts";

/*
 * filter-chips.fixture.tsx's page on a layout that, at tablet width, takes the
 * page's buttons off the filters' row and puts them beside the title, so a
 * resize mounts them again. filter-actions-browser.test.ts serves it.
 */
const { tablet } = STANDARD_LAYOUT.widths;
tablet.top = tablet.top.map((row) =>
  row.row === "controls"
    ? { ...row, end: ["freshness"] }
    : row.row === "heading"
      ? { ...row, end: ["actions"] }
      : row,
);
// After the change: the fixture copies the layout as it loads.
void import("./filter-chips.fixture");
