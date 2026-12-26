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

it("is a small chip in the filter bar: a clock with no words while nothing is late", async () => {
  await openWith({ complete: true, transformed_at: null, inputs: [ORDERS] });
  const found = pill();
  expect(found?.closest("fieldset")).not.toBeNull();
  expect(found?.dataset.fresh).toBe("fresh");
  expect(found?.textContent).toBe("");
  expect(found?.querySelector("svg")).not.toBeNull();
  expect(found?.getAttribute("aria-label")).toBe(
    "Updated 2 h ago · through 24 Nov",
  );
  expect(found?.getAttribute("aria-haspopup")).toBe("dialog");
});

it("shows its age in words as a chip where the layout says so, but not when late", async () => {
  const openChip = (inputs: Freshness["inputs"]) =>
    openAt("/pages/sales/overview", (client) => {
      const layout = structuredClone(PAGE.layout_definition);
      for (const width of Object.values(layout.widths))
        width.settings.freshness.size = "chip";
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        layout_definition: layout,
        data_freshness: { complete: true, transformed_at: null, inputs },
      });
    });
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-24T12:00:00Z"));
  await openChip([ORDERS]);
  expect(pill()?.dataset.size).toBe("chip");
  expect(pill()?.textContent).toBe("2 h ago");
  close();
  await openChip([ADS]);
  expect(pill()?.dataset.size).toBeUndefined();
});

it("turns to the warning role and says which input is behind, not by colour alone", async () => {
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [ORDERS, ADS],
  });
  expect(pill()?.dataset.fresh).toBe("behind");
  expect(pill()?.textContent).toBe("");
  expect(pill()?.getAttribute("aria-label")).toBe(
    "Meta ads spend is behind · through 22 Nov",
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
  expect(pill()?.textContent).toBe("");
  expect(pill()?.getAttribute("aria-label")).toBe(
    "2 inputs are behind · through 22 Nov",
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
  expect(panel.querySelector(".fresh-said")?.textContent).toBe(
    "Meta ads spend is behind · through 22 Nov",
  );
  expect(panel.textContent).toContain(
    "Oldest input load 22 Nov 2026, 06:12 UTC",
  );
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
  expect(pill()?.getAttribute("aria-label")).toBe(
    "Known inputs updated 2 h ago · through 24 Nov",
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

it("says when a source without new rows was checked, and takes its age from that", async () => {
  const quiet = {
    ...ORDERS,
    node_id: "raw_table:shop.holidays",
    label: "Holidays",
    loaded_at: "2026-03-02T06:00:00Z",
    source_updated_at: null,
    checked_at: "2026-11-24T06:35:00Z",
  };
  const never = {
    ...quiet,
    node_id: "raw_table:shop.refunds",
    label: "Refunds",
    loaded_at: null,
  };
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [ORDERS, quiet, never],
  });
  expect(pill()?.dataset.fresh).toBe("fresh");
  expect(pill()?.getAttribute("aria-label")).toBe(
    "Up to date as of 24 Nov, 06:35 · through 24 Nov",
  );
  const panel = openList();
  expect(rows(panel).map((each) => each.text)).toEqual([
    "Shopify ordersLoaded 24 Nov, 10:00",
    "HolidaysNo new rows since 2 Mar. Checked 24 Nov, 06:35",
    "RefundsNo new rows. Checked 24 Nov, 06:35",
  ]);
  expect(panel.textContent).toContain(
    "Oldest input load or check 24 Nov 2026, 06:35 UTC",
  );
  expect(panel.textContent).not.toContain("load record");
  close();
  await openWith({ complete: false, transformed_at: null, inputs: [quiet] });
  expect(pill()?.getAttribute("aria-label")).toBe(
    "Known inputs up to date as of 24 Nov, 06:35 · through 24 Nov",
  );
  close();
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [
      ORDERS,
      { ...quiet, checked_at: "2026-11-22T06:35:00Z", behind: true },
    ],
  });
  expect(pill()?.getAttribute("aria-label")).toBe(
    "Holidays is behind · through 22 Nov",
  );
  expect(rows(openList())[1]).toMatchObject({
    text: "HolidaysBehind. No new rows since 2 Mar. Last checked 22 Nov, 06:35",
    behind: true,
  });
});

it("says that a live input is not shown, without a name or a date", async () => {
  await openWith({
    complete: false,
    transformed_at: null,
    inputs: [ORDERS],
    live_input_withheld: true,
  });
  const panel = openList();
  expect(rows(panel)).toHaveLength(1);
  expect(panel.textContent).toContain("A live input is not shown");
  expect(panel.textContent).not.toContain("only part of the upstream data");
});

it("keeps its mark when every input is kept from the reader", async () => {
  await openWith({
    complete: false,
    transformed_at: null,
    inputs: [],
    live_input_withheld: true,
  });
  expect(pill()?.getAttribute("aria-label")).toBe("Load time unknown");
  const panel = openList();
  expect(rows(panel)).toHaveLength(0);
  expect(panel.textContent).toContain("A live input is not shown");
});

it("says the load time is unknown when no input has a load record", async () => {
  await openWith({
    complete: false,
    transformed_at: null,
    inputs: [{ ...ORDERS, loaded_at: null, source_updated_at: null }],
  });
  expect(pill()?.getAttribute("aria-label")).toBe("Load time unknown");
});

it("lists a frozen input with its date, and takes its age from the others", async () => {
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [
      ORDERS,
      { ...ADS, label: "Old shop", behind: false, frozen: true },
    ],
  });
  expect(pill()?.dataset.fresh).toBe("fresh");
  expect(pill()?.getAttribute("aria-label")).toBe(
    "Updated 2 h ago · through 24 Nov",
  );
  const panel = openList();
  expect(rows(panel).map((each) => each.text)).toEqual([
    "Shopify ordersLoaded 24 Nov, 10:00",
    "Old shopFrozen, through 22 Nov, 06:12",
  ]);
  expect(panel.textContent).toContain("its age is not counted");
});

it("says so when every input is frozen", async () => {
  await openWith({
    complete: true,
    transformed_at: null,
    inputs: [{ ...ADS, behind: false, frozen: true }],
  });
  expect(pill()?.dataset.fresh).toBe("fresh");
  expect(pill()?.getAttribute("aria-label")).toBe(
    "Every input is frozen · through 22 Nov",
  );
  close();
  await openWith({
    complete: false,
    transformed_at: null,
    inputs: [{ ...ADS, behind: false, frozen: true }],
  });
  expect(pill()?.getAttribute("aria-label")).toContain(
    "Every known input is frozen",
  );
});

it("warns, and never looks fresh, when no input has a load record", async () => {
  await openWith({
    complete: false,
    transformed_at: null,
    inputs: [
      { ...ORDERS, loaded_at: null, source_updated_at: null, behind: true },
      {
        ...ORDERS,
        node_id: "dlt_source:klaviyo",
        label: "Klaviyo",
        loaded_at: null,
        source_updated_at: null,
        behind: true,
      },
    ],
  });
  expect(pill()?.dataset.fresh).toBe("behind");
  expect(pill()?.getAttribute("aria-label")).toBe("Load time unknown");
  expect(openList().textContent).toContain("No load record");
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
  expect(pill()?.getAttribute("aria-label")).toBe(
    "Updated 4 h ago · through 24 Nov",
  );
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
  const text = () => pill()?.getAttribute("aria-label");
  expect(text()).toBe("Updated 30 min ago · through 24 Nov");
  vi.setSystemTime(new Date("2026-11-24T12:20:00Z"));
  act(() => tick?.());
  expect(text()).toBe("Updated 50 min ago · through 24 Nov");
  close();
  expect(clear).toHaveBeenCalledWith(77);
});

const tip = () => document.querySelector<HTMLElement>("[role=tooltip]");
const pointer = (type: string, pointerType = "mouse") => {
  act(() => {
    pill()?.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType }),
    );
  });
};
const LATE = {
  complete: true,
  transformed_at: null,
  inputs: [ORDERS, ADS],
};

it("says it in full as a tip on hover, and takes it back when the pointer leaves", async () => {
  await openWith(LATE);
  expect(tip()).toBeNull();
  pointer("pointerover");
  expect(tip()?.textContent).toBe("Meta ads spend is behind · through 22 Nov");
  // The chip's own name already says it: the tip adds no second description.
  expect(pill()?.hasAttribute("aria-describedby")).toBe(false);
  // It takes no focus and no click, so it never covers what is under it.
  expect(document.activeElement).not.toBe(tip());
  pointer("pointerout");
  expect(tip()).toBeNull();
});

it("leaves a finger's touch to the click: it shows no tip, and the tap opens the list", async () => {
  await openWith(LATE);
  pointer("pointerover", "touch");
  expect(tip()).toBeNull();
  const panel = openList();
  expect(panel.querySelector(".fresh-said")?.textContent).toBe(
    "Meta ads spend is behind · through 22 Nov",
  );
});

it("shows the tip when the keyboard focuses the chip, and Escape puts it away", async () => {
  await openWith(LATE);
  act(() => pill()?.focus());
  expect(tip()?.textContent).toBe("Meta ads spend is behind · through 22 Nov");
  act(() => {
    pill()?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(tip()).toBeNull();
  act(() => pill()?.blur());
  act(() => pill()?.focus());
  expect(tip()).not.toBeNull();
  act(() => pill()?.blur());
  expect(tip()).toBeNull();
});

it("shows no tip for a press, and none while the list is open", async () => {
  await openWith(LATE);
  pointer("pointerover");
  expect(tip()).not.toBeNull();
  pointer("pointerdown");
  act(() => pill()?.focus());
  openList();
  expect(tip()).toBeNull();
  expect(pill()?.getAttribute("aria-expanded")).toBe("true");
});

const escapeFrom = (target: Element) => {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
};

it("puts a hover tip away on Escape wherever focus is", async () => {
  await openWith(LATE);
  pointer("pointerover");
  expect(tip()).not.toBeNull();
  escapeFrom(document.body);
  expect(tip()).toBeNull();
  // Leaving and coming back says it again.
  pointer("pointerout");
  pointer("pointerover");
  expect(tip()).not.toBeNull();
});

it("shows no tip when the list closes and gives the chip its focus back, and shows it the next time the keyboard arrives", async () => {
  await openWith(LATE);
  const panel = openList();
  escapeFrom(panel);
  expect(document.querySelector(".pop")).toBeNull();
  expect(document.activeElement).toBe(pill());
  expect(tip()).toBeNull();
  act(() => pill()?.blur());
  act(() => pill()?.focus());
  expect(tip()).not.toBeNull();
});

it("shows the tip on the next keyboard focus after the list closed to a press elsewhere", async () => {
  await openWith(LATE);
  openList();
  act(() => {
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(document.querySelector(".pop")).toBeNull();
  act(() => pill()?.blur());
  act(() => pill()?.focus());
  expect(tip()?.textContent).toBe("Meta ads spend is behind · through 22 Nov");
});

it("does not keep a press for a browser that never focuses a pressed button", async () => {
  await openWith(LATE);
  pointer("pointerdown");
  pointer("pointerup");
  act(() => pill()?.focus());
  expect(tip()).not.toBeNull();
});
