import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { type Page, pageQuery } from "./data";
import { ago } from "./freshness";
import { close, openAt, PAGE } from "./test-open";

afterEach(() => {
  vi.restoreAllMocks();
  close();
});

type Freshness = NonNullable<Page["data_freshness"]>;

const ORDERS = {
  node_id: "dlt_source:shopify.orders",
  label: "Shopify orders",
  loaded_at: "2026-11-24T10:00:00Z",
  source_updated_at: "2026-11-24T09:30:00Z",
  behind: false,
};
const ADS = {
  node_id: "dlt_source:meta_ads.spend",
  label: "Meta ads spend",
  loaded_at: "2026-11-22T06:12:00Z",
  source_updated_at: "2026-11-22T06:00:00Z",
  behind: true,
};

const openWith = (freshness: Freshness | undefined, kind = PAGE.kind) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      kind,
      data_freshness: freshness,
    });
  });

const pill = () => document.querySelector<HTMLButtonElement>(".fresh");
const openList = () => {
  act(() => pill()?.click());
  const panel = document.querySelector<HTMLElement>(".pop");
  if (panel === null) throw new Error("no freshness list");
  return panel;
};
const rows = (panel: HTMLElement) =>
  [...panel.querySelectorAll<HTMLAnchorElement>(".src-row")].map((each) => ({
    text: each.textContent,
    behind: each.hasAttribute("data-behind"),
    href: each.getAttribute("href"),
  }));

it("reads elapsed time in words", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  expect(ago("2026-11-24T11:59:30Z", now)).toBe("just now");
  expect(ago("2026-11-24T11:35:00Z", now)).toBe("25 min ago");
  expect(ago("2026-11-24T10:00:00Z", now)).toBe("2 h ago");
  expect(ago("2026-11-21T10:00:00Z", now)).toBe("3 days ago");
});

it("shows when the inputs last loaded and the date the numbers run through, in the filter bar", async () => {
  await openWith({ complete: true, transformed_at: null, inputs: [ORDERS] });
  const found = pill();
  expect(found?.closest("fieldset")).not.toBeNull();
  expect(found?.dataset.fresh).toBe("fresh");
  expect(found?.textContent).toBe("Updated 2 h agothrough 24 Nov");
  expect(found?.querySelector("svg")).not.toBeNull();
  expect(found?.querySelector("time")?.getAttribute("datetime")).toBe(
    ORDERS.source_updated_at,
  );
  expect(found?.getAttribute("aria-haspopup")).toBe("dialog");
});

it("turns to the warning role and says which input is behind, not by colour alone", async () => {
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [ORDERS, ADS],
  });
  expect(pill()?.dataset.fresh).toBe("behind");
  expect(pill()?.querySelector(".fresh-text")?.textContent).toBe(
    "Meta ads spend is behind",
  );
  expect(pill()?.querySelector(".fresh-thru")?.textContent).toBe(
    "through 22 Nov",
  );
  expect(pill()?.querySelector("svg")).not.toBeNull();
});

it("counts the inputs behind when there are several", async () => {
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [
      ADS,
      { ...ADS, node_id: "dlt_source:google_ads", label: "Google" },
    ],
  });
  expect(pill()?.querySelector(".fresh-text")?.textContent).toBe(
    "2 inputs are behind",
  );
});

it("lists each input with its last load, marking the ones behind", async () => {
  await openWith({
    complete: true,
    transformed_at: "2026-11-24T10:30:00Z",
    inputs: [ORDERS, ADS],
  });
  const panel = openList();
  expect(panel.textContent).toContain("Data freshness");
  expect(rows(panel)).toEqual([
    {
      text: "Shopify ordersLoaded 24 Nov, 10:00",
      behind: false,
      href: "/catalog/lineage/dlt_source%3Ashopify.orders",
    },
    {
      text: "Meta ads spendBehind. Last loaded 22 Nov, 06:12",
      behind: true,
      href: "/catalog/lineage/dlt_source%3Ameta_ads.spend",
    },
  ]);
  expect(panel.textContent).toContain(
    "An input that is behind has not loaded on time",
  );
  expect(panel.textContent).toContain(
    "Oldest contributing dbt rebuild 24 Nov 2026, 10:30 UTC",
  );
  expect(pill()?.getAttribute("aria-expanded")).toBe("true");
});

it("says honestly when freshness is incomplete", async () => {
  await openWith({
    complete: false,
    transformed_at: null,
    inputs: [
      ORDERS,
      {
        ...ORDERS,
        node_id: "dlt_source:klaviyo",
        label: "Klaviyo",
        loaded_at: null,
        source_updated_at: null,
      },
    ],
  });
  expect(pill()?.dataset.fresh).toBe("partial");
  expect(pill()?.querySelector(".fresh-text")?.textContent).toBe(
    "Known inputs updated 2 h ago",
  );
  const panel = openList();
  expect(rows(panel).map((each) => each.text)).toEqual([
    "Shopify ordersLoaded 24 Nov, 10:00",
    "KlaviyoNo load record",
  ]);
  expect(panel.textContent).toContain("Some inputs have no load record.");
  expect(panel.textContent).toContain(
    "Freshness could be traced for only part of the upstream data.",
  );
});

it("says the load time is unknown when no input has a load record", async () => {
  await openWith({
    complete: false,
    transformed_at: null,
    inputs: [{ ...ORDERS, loaded_at: null, source_updated_at: null }],
  });
  expect(pill()?.textContent).toBe("Load time unknown");
});

it.each([
  ["no freshness data", undefined],
  ["no traced inputs", { complete: false, transformed_at: null, inputs: [] }],
])("shows no pill when the page has %s", async (_case, freshness) => {
  await openWith(freshness);
  expect(pill()).toBeNull();
});

it("shows no pill on a guide", async () => {
  await openWith(
    { complete: true, transformed_at: null, inputs: [ORDERS] },
    "guide",
  );
  expect(pill()).toBeNull();
});

it("runs Updated from the oldest load and through from it when one input has no source update", async () => {
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [
      ORDERS,
      {
        ...ORDERS,
        node_id: "dlt_source:klaviyo",
        label: "Klaviyo",
        loaded_at: "2026-11-24T08:00:00Z",
        source_updated_at: null,
      },
    ],
  });
  expect(pill()?.dataset.fresh).toBe("fresh");
  expect(pill()?.querySelector(".fresh-text")?.textContent).toBe(
    "Updated 4 h ago",
  );
  const thru = pill()?.querySelector("time");
  expect(thru?.getAttribute("datetime")).toBe("2026-11-24T08:00:00Z");
  expect(thru?.textContent).toBe("24 Nov");
});

it("re-reads the elapsed time each minute while mounted and stops on unmount", async () => {
  let tick: (() => void) | undefined;
  const set = vi
    .spyOn(globalThis, "setInterval")
    .mockImplementation((callback: () => void, delay?: number) => {
      if (delay === 60_000) tick = callback;
      return 77 as never;
    });
  const clear = vi.spyOn(globalThis, "clearInterval");
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [{ ...ORDERS, loaded_at: "2026-11-24T11:30:00Z" }],
  });
  expect(set).toHaveBeenCalledWith(expect.any(Function), 60_000);
  const text = () => pill()?.querySelector(".fresh-text")?.textContent;
  expect(text()).toBe("Updated 30 min ago");
  vi.setSystemTime(new Date("2026-11-24T12:20:00Z"));
  act(() => tick?.());
  expect(text()).toBe("Updated 50 min ago");
  close();
  expect(clear).toHaveBeenCalledWith(77);
});
