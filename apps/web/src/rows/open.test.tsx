import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { HintsDrawn } from "../pages/hint";
import { pageFilters } from "../pages/filters";
import { RowsHost } from "./host";
import { RowsNumber, SeeRowsButton } from "./number";
import {
  groupFilter,
  pageTarget,
  RowsContext,
  stepRange,
  type RowsTarget,
} from "./open";

const viewing = vi.hoisted((): { data: object | null } => ({ data: null }));
vi.mock("../shell/viewing", () => ({ useViewing: () => viewing }));
vi.mock("@tanstack/react-router", () => ({ useLocation: () => "/pages/a" }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const FILTERS = pageFilters(
  [],
  {},
  { today: "2026-11-25", weekStarts: "monday" },
);
const TARGET: RowsTarget = {
  dataset: "shop",
  metric: "sales",
  label: "Sales",
  filters: [],
};
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});
function draw(children: ReactNode): HTMLElement {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root?.render(children));
  return host;
}

it("covers a whole week or month, and only the days the chart reads", () => {
  const year = { start: "2026-01-01", end: "2026-11-24" };
  expect(stepRange("2026-11-09", "week", year)).toEqual({
    start: "2026-11-09",
    end: "2026-11-15",
  });
  expect(stepRange("2026-02-01T00:00:00.000", "month", year)).toEqual({
    start: "2026-02-01",
    end: "2026-02-28",
  });
  expect(stepRange("2026-11-23", "week", year)).toEqual({
    start: "2026-11-23",
    end: "2026-11-24",
  });
  expect(stepRange("2025-12-29", "week", year)).toEqual({
    start: "2026-01-01",
    end: "2026-01-04",
  });
  expect(stepRange("2026-11-09", "day", year)).toEqual({
    start: "2026-11-09",
    end: "2026-11-09",
  });
});

it("turns a heading's value into the filter that finds it", () => {
  expect(groupFilter("orders.channel", "Web")).toEqual({
    field: "orders.channel",
    operator: "is",
    values: ["Web"],
  });
  expect(groupFilter("orders.channel", null)).toEqual({
    field: "orders.channel",
    operator: "is_null",
  });
  // A heading that is no plain field cannot limit the rows, so nothing opens.
  expect(groupFilter("orders.date | week()", "2026-11-09")).toBeNull();
  expect(groupFilter("orders.channel", ["Web"])).toBeNull();
});

it("holds a page's number to its period, its own limits and its group", () => {
  const ref = {
    dataset: "shop",
    metric: "sales",
    where: [{ field: "orders.market", label: "Market", values: ["DK"] }],
  };
  const group = groupFilter("orders.channel", "Web");
  if (group === null) throw new Error("No filter");
  expect(
    pageTarget(ref, {
      label: "Sales",
      filters: FILTERS,
      parameter: null,
      groups: [group],
    }),
  ).toEqual({
    dataset: "shop",
    metric: "sales",
    label: "Sales",
    range: FILTERS.range,
    filters: [
      { field: "orders.market", operator: "is", values: ["DK"] },
      { field: "orders.channel", operator: "is", values: ["Web"] },
    ],
  });
  expect(
    pageTarget(ref, {
      label: "Sales",
      filters: FILTERS,
      parameter: null,
      range: null,
    }),
  ).not.toHaveProperty("range");
});

it("opens the rows from a number without following what is around it", () => {
  const open = vi.fn();
  const around = vi.fn();
  const host = draw(
    <HintsDrawn.Provider value={true}>
      <RowsContext.Provider value={open}>
        <div onClick={around}>
          <RowsNumber target={TARGET}>1,200</RowsNumber>
        </div>
        <SeeRowsButton target={TARGET} />
      </RowsContext.Provider>
    </HintsDrawn.Provider>,
  );
  const [number, control] = host.querySelectorAll("button");
  act(() => number?.click());
  expect(open).toHaveBeenCalledWith(TARGET, number);
  expect(around).not.toHaveBeenCalled();
  expect(control?.getAttribute("aria-label")).toBe("See the rows: Sales");
  act(() => control?.click());
  expect(open).toHaveBeenLastCalledWith(TARGET, control);
});

it("is the plain number on an export, and where a number has no rows to open", () => {
  const open = vi.fn();
  const host = draw(
    <RowsContext.Provider value={open}>
      <HintsDrawn.Provider value={false}>
        <RowsNumber target={TARGET}>1,200</RowsNumber>
        <SeeRowsButton target={TARGET} />
      </HintsDrawn.Provider>
      <HintsDrawn.Provider value={true}>
        <RowsNumber target={null}>12%</RowsNumber>
      </HintsDrawn.Provider>
    </RowsContext.Provider>,
  );
  expect(host.querySelector("button")).toBeNull();
  expect(host.textContent).toBe("1,20012%");
});

it("is the plain number while an admin views as another person", () => {
  const drawn = (
    <HintsDrawn.Provider value={true}>
      <RowsHost>
        <RowsNumber target={TARGET}>1,200</RowsNumber>
        <SeeRowsButton target={TARGET} />
      </RowsHost>
    </HintsDrawn.Provider>
  );
  expect(draw(drawn).querySelectorAll("button")).toHaveLength(2);
  act(() => root?.unmount());
  viewing.data = { target: "someone" };
  const host = draw(drawn);
  viewing.data = null;
  expect(host.querySelector("button")).toBeNull();
  expect(host.textContent).toBe("1,200");
});
