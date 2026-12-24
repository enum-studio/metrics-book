import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { PreviewIdentity, type PreviewViewer } from "../../preview-context";
import { WaterfallFigure } from "./figure";
import type { WaterfallRow } from "@metrics-book/charts/waterfall";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const rows: WaterfallRow[] = [
  {
    kind: "opening",
    label: "Opening balance",
    current: 3100,
    base: 3100,
    comparison: 2900,
    better: "up",
    withheld: false,
  },
  {
    kind: "step",
    label: "Received",
    current: 210,
    base: 210,
    comparison: 200,
    better: "up",
    withheld: false,
  },
  {
    kind: "step",
    label: "Shipped",
    current: -100,
    base: -100,
    comparison: -150,
    better: "up",
    withheld: false,
  },
  {
    kind: "rest",
    label: "Other",
    current: -10,
    base: -10,
    comparison: 0,
    better: "neither",
    withheld: false,
  },
  {
    kind: "closing",
    label: "Closing balance",
    current: 3200,
    base: 3200,
    comparison: 2950,
    better: "up",
    withheld: false,
  },
];

function draw(data = rows, compare = true, preview?: PreviewViewer) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root?.render(
      <PreviewIdentity value={preview}>
        <WaterfallFigure
          rows={data}
          label="units in stock"
          openingDate="2026-02-28"
          scale="zoomed"
          ranges={{
            range: { start: "2026-03-01", end: "2026-03-31" },
            comparison: compare
              ? { start: "2025-03-01", end: "2025-03-31" }
              : null,
          }}
          formats={data.map(() => "#,##0")}
          brand={{ locale: "en-GB", currency: "EUR" }}
        />
      </PreviewIdentity>,
    ),
  );
}

it("changes the scale, links keyboard focus to the bars and uses the signed loss denominator", () => {
  draw();
  expect(document.querySelector("h3")?.textContent).toBe(
    "3,200 units in stock on 31 Mar",
  );
  const cells = document.querySelectorAll<HTMLTableRowElement>("tbody tr");
  const loss = cells[2];
  if (!loss) throw new Error("Missing shipped units");
  expect(loss.lastElementChild?.textContent).toBe("-33.3%");
  expect(loss.lastElementChild?.getAttribute("data-tone")).toBe("better");
  expect(cells[3]?.lastElementChild?.getAttribute("data-tone")).toBeNull();
  expect(cells[3]?.lastElementChild?.textContent).toBe("—");
  act(() => {
    loss.focus();
  });
  expect(
    document.querySelectorAll("[data-bar]")[2]?.hasAttribute("data-active"),
  ).toBe(true);
  const zero = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "From zero",
  );
  expect(document.body.textContent).toContain("Axis starts at ");
  act(() => zero?.click());
  expect(zero?.getAttribute("aria-pressed")).toBe("true");
  expect(document.body.textContent).not.toContain("Axis starts at ");
});

it.each(["person", "service_account"] as const)(
  "keeps the chart and its baseline without a scale switch in a %s preview",
  (viewer) => {
    draw(rows, true, viewer);
    expect(document.querySelector('[aria-label="Chart scale"]')).toBeNull();
    expect(document.querySelectorAll("[data-bar]")).toHaveLength(rows.length);
    expect(document.body.textContent).toContain("Axis starts at ");
    expect(
      document.querySelector("tbody tr:last-child")?.textContent,
    ).toContain("3,200");
  },
);

it("keeps readable rows when a part is withheld and drops the plot and comparison columns", () => {
  draw(
    rows
      .filter((row) => row.kind !== "rest")
      .map((row) =>
        row.kind === "step" ? { ...row, current: null, withheld: true } : row,
      ),
    false,
  );
  expect(document.querySelector("[data-bar]")).toBeNull();
  expect(document.querySelectorAll("thead th")).toHaveLength(2);
  expect(document.querySelector("tbody")?.textContent).toContain(
    "Not available",
  );
});
