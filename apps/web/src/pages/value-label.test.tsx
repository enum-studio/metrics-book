import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pivotText } from "@metrics-book/charts/page-queries";
import type { Page } from "./data";
import { PageDefinition } from "./definition-context";
import { PivotGrid } from "./blocks/pivot/index";
import { usePageLabelOf } from "./value-label";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const FIELD = "fct_orders_base__orders.fulfillment_status";
const page = {
  value_names: {
    [FIELD]: {
      names: { unfulfilled: "Not shipped" },
      tones: { unfulfilled: "bad" },
      descriptions: {
        partial: "Some lines have shipped and the rest are still to go.",
        unfulfilled: "Nothing has shipped, or the order was cancelled first.",
      },
    },
  },
} as unknown as Page;

function Label({ value }: { value: string }) {
  const labelOf = usePageLabelOf();
  return <p id="label">{labelOf(value, FIELD, { alone: true })}</p>;
}

let root: Root | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});
const render = (value: string) => {
  act(() => {
    root?.render(
      <PageDefinition.Provider value={page}>
        <Label value={value} />
      </PageDefinition.Provider>,
    );
  });
};
const shown = () => document.querySelector("[data-explained]")?.textContent;

it("opens a described value's meaning, with its display name, on a tap", () => {
  render("unfulfilled");
  const name = document.querySelector<HTMLElement>("#label button");
  expect(name?.textContent).toBe("Not shipped");
  act(() => {
    name?.click();
  });
  expect(shown()).toBe(
    "Not shippedNothing has shipped, or the order was cancelled first.",
  );
  act(() => {
    name?.click();
  });
  expect(shown()).toBeUndefined();
});

it("opens it on hover, and draws a value with no description as plain text", () => {
  render("partial");
  const holder = document.querySelector<HTMLElement>("#label .explained");
  act(() => {
    holder?.dispatchEvent(
      Object.assign(new MouseEvent("pointerover", { bubbles: true }), {
        pointerType: "mouse",
      }),
    );
    vi.advanceTimersByTime(150);
  });
  expect(shown()).toContain("Some lines have shipped");
  render("fulfilled");
  expect(document.querySelector("#label button")).toBeNull();
  expect(document.querySelector("#label")?.textContent).toBe("Fulfilled");
});

it("marks a state before its name, and nothing else", () => {
  render("unfulfilled");
  const marked = document.querySelector<HTMLElement>("#label .value-tone");
  expect(marked?.dataset.tone).toBe("bad");
  expect(marked?.textContent).toBe("Not shipped");
  render("partial");
  expect(document.querySelector("#label .value-tone")).toBeNull();
});

it("makes the headings of a pivot buttons only where a value has a meaning", () => {
  const pivot = {
    rows: "dim_ecommerce_high_level__countries.shipping_country_code",
    columns: FIELD,
    heat: true,
  };
  const html = renderToStaticMarkup(
    <PageDefinition.Provider value={page}>
      <PivotGrid
        pivot={pivot}
        metric="number_of_orders"
        cells={[
          { r: "SE", c: "partial", v: 1 },
          { r: "SE", c: "fulfilled", v: 2 },
          { r: "SE", c: "unfulfilled", v: 3 },
        ]}
        partial={false}
        truncated={false}
        totals={null}
        format={(value) =>
          pivotText(value, null, { locale: "en", currency: "EUR" })
        }
      />
    </PageDefinition.Provider>,
  );
  expect(html).toMatch(
    /<th role="columnheader" scope="col"><span class="explained"><button[^>]*>Partial<\/button><\/span><\/th>/,
  );
  expect(html).toContain('<th role="columnheader" scope="col">Fulfilled</th>');
  expect(html).toContain(
    '<th role="columnheader" scope="col"><span class="value-tone" data-tone="bad">',
  );
});
