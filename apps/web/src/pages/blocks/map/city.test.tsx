import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient } from "@tanstack/react-query";
import { act, useEffect, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../../../api/client";
import type { CityMapProps } from "../../../charts/city/map";
import type { MapChartProps } from "../../../charts/map";
import { fitBounds, type MapPoint } from "../../../charts/map-layout";
import { brandQuery, parseBrand } from "../../../shell/brand";
import { DEFAULT_LOOK } from "../../../shell/brand-look.fixture";
import { pageQuery, type Page } from "../../data";
import { BlockChoicesContext } from "../../block-choices";
import { BlockIdContext, pageReadQuery } from "../../page-read";
import { PreviewIdentity } from "../../preview-context";
import { previewRoot } from "../../preview-root";
import { pageFilters } from "../../filters";
import { close, openAt, OVER, PAGE, SHELL } from "../../test-open";
import { personViewer } from "../../viewer";
import { City, type CityProps } from "./city";
import { mapQuery, type MapAnswer } from "./data";
import MapBlock from "./index";
import { mixesOf, mixQuery, placeOf, type MixAnswer } from "./mix";
import { streetsQuery } from "./streets";

// MapLibre needs WebGL, so the street map is a stand-in that keeps what the
// block hands it and reports the land it is told to show.
const map = vi.hoisted(
  (): {
    last?: CityMapProps;
    shown: unknown[];
    able: boolean;
    theme: unknown;
  } => ({
    shown: [],
    able: true,
    theme: {
      categorical: ["#336699"],
      roles: { previous: "#999999" },
      tones: { bad: "#993a33", watch: "#df911a", fine: "#438c56" },
    },
  }),
);
vi.mock("../../../charts/city/map", () => ({
  default: function Streets(props: CityMapProps) {
    const { ref, onBounds, start } = props;
    useEffect(() => {
      map.last = props;
    });
    useEffect(() => {
      onBounds(start);
    }, [onBounds]);
    useImperativeHandle(ref, () => ({
      show: (bounds) => {
        map.shown.push(bounds);
        onBounds(bounds);
      },
      reveal: ({ label }) => {
        map.shown.push(label);
      },
      leave: () => {
        map.shown.push("back");
      },
    }));
    return <div data-streets />;
  },
}));
vi.mock("../../../charts/map", () => ({
  default: function Plain({ fit, onBounds }: MapChartProps) {
    useEffect(() => {
      onBounds?.(fit);
    }, [fit, onBounds]);
    return <div data-plain={JSON.stringify(fit)} />;
  },
}));
// The palette comes from the instance's stylesheet, which no test loads.
vi.mock("../../../charts/theme", async (original) => ({
  ...(await original()),
  useChartTheme: () => map.theme,
}));
vi.mock("./streets", async (original) => ({
  ...(await original()),
  drawsStreets: () => map.able,
}));

vi.setConfig({ testTimeout: 60000 });
beforeEach(() => {
  map.last = undefined;
  map.shown = [];
  map.able = true;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const VISITS = { dataset: "shop", metric: "number_of_store_visits" };
const RATING = { dataset: "shop", metric: "store_rating" };
const LISBON = { west: -9.3, south: 38.6, east: -9, north: 38.9 };
const PORTO = { west: -8.7, south: 41.1, east: -8.5, north: 41.2 };
const INPUTS = {
  points: "stores.location_id",
  latitude: "stores.latitude",
  longitude: "stores.longitude",
  label: "stores.store_name",
  category: "stores.store_type",
  metrics: [VISITS, RATING],
  views: ["points", "clusters"],
  link: "stores/[location_id]",
  compare: true,
  places: [
    { name: "Lisbon", bounds: LISBON },
    { name: "Porto", bounds: PORTO },
  ],
};
const store = (
  key: string,
  label: string,
  value: number,
  place: "lisbon" | "porto" = "lisbon",
  category = "gym",
): MapPoint => ({
  key,
  label,
  latitude: (place === "lisbon" ? 38.7 : 41.15) + Number(key) / 1000,
  longitude: (place === "lisbon" ? -9.1 : -8.6) + Number(key) / 1000,
  category,
  value,
});
const answer = (points: MapPoint[], extra: Partial<MapAnswer> = {}) => ({
  points,
  missing: 0,
  capped: false,
  label: "Number of store visits",
  format: "#,##0",
  direction: "higher" as const,
  dated: true,
  amount: true,
  csv: "/api/v1/query-results/map.csv",
  data: { columns: [], rows: [] },
  ...extra,
});
const VISITED = [
  store("1", "Amber Gym", 900),
  store("2", "Birch Hotel", 300, "lisbon", "hotel"),
  store("3", "Cedar Gym", 600),
  store("4", "Dune Padel", 500, "porto", "padel"),
];
const STREETS = {
  version: "0123456789abcdef",
  areas: [],
  names: [],
  credits: [
    { label: "Protomaps", url: "https://protomaps.com" },
    { label: "© OpenStreetMap", url: "https://openstreetmap.org/copyright" },
  ],
};
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { ...OVER, weekStarts: "monday" },
);

const settle = async () => {
  for (let round = 0; round < 4; round++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
type Setting = {
  address?: string;
  version?: string | null;
  opens?: string;
  linked?: boolean;
  mix?: MixAnswer;
  count?: object;
  seed?: (client: QueryClient) => void;
  names?: Page["value_names"];
  drawn?: string;
};
const show = async (
  points: MapPoint[] = VISITED,
  {
    address = "",
    version = STREETS.version,
    opens,
    linked = true,
    mix,
    count,
    seed,
    names,
    drawn = "[data-streets], [data-plain]",
  }: Setting = {},
) => {
  const inputs = {
    ...INPUTS,
    ...(opens === undefined ? {} : { opens }),
    ...(mix === undefined ? {} : { mix: MIX, category: undefined }),
    ...(count === undefined ? {} : { count }),
    ...(linked ? {} : { link: undefined }),
  };
  const opened = await openAt(`/pages/sales/overview${address}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      days: OVER,
      sections: [{ blocks: [{ map: inputs }] }] as Page["sections"],
      ...(names && { value_names: names }),
    });
    client.setQueryData(streetsQuery.queryKey, { ...STREETS, version });
    const put = (
      ref: typeof VISITS,
      period: "current" | "comparison",
      data: MapAnswer,
    ) =>
      client.setQueryData(
        mapQuery(ref, inputs, FILTERS, null, period).queryKey,
        data,
      );
    put(VISITS, "current", answer(points));
    put(
      VISITS,
      "comparison",
      answer([store("1", "Amber Gym", 600), store("3", "Cedar Gym", 800)]),
    );
    const rating = { label: "Store rating", format: "0.0", amount: false };
    put(
      RATING,
      "current",
      answer(
        points.map((point, index) => ({ ...point, value: 3 + index / 2 })),
        rating,
      ),
    );
    put(RATING, "comparison", answer([], rating));
    if (mix !== undefined)
      client.setQueryData(
        mixQuery(VISITS, inputs, FILTERS, null).queryKey,
        mix,
      );
    seed?.(client);
  });
  // The first test waits for the map's own code to load, on a busy machine too.
  await vi.waitFor(
    async () => {
      await settle();
      expect(document.querySelector(drawn)).not.toBeNull();
    },
    { timeout: 20_000 },
  );
  return opened;
};
const cards = () =>
  [...document.querySelectorAll("[data-map-list] li")].map((item) =>
    item.textContent.trim(),
  );
const named = (name: string) => {
  const found = [
    ...document.querySelectorAll<HTMLElement>("button, select, input, a"),
  ].find(
    (each) =>
      (each.getAttribute("aria-label") ??
        each.closest("label")?.querySelector("span")?.textContent ??
        each.textContent) === name || each.textContent === name,
  );
  if (found === undefined) throw new Error(`Nothing is named ${name}`);
  return found;
};
const press = async (name: string) => {
  await act(async () => {
    named(name).click();
    await Promise.resolve();
  });
  await settle();
};
const set = async (name: string, value: string) => {
  const field = named(name) as HTMLInputElement | HTMLSelectElement;
  const prototype =
    field instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(
      field,
      value,
    );
    field.dispatchEvent(
      new Event(field instanceof HTMLSelectElement ? "change" : "input", {
        bubbles: true,
      }),
    );
    await Promise.resolve();
  });
  await settle();
};

it("opens on the first place, lists what is in view and says each point's change", async () => {
  await show();
  expect(map.last?.start).toEqual(LISBON);
  // The store in Porto is on the map and not in the list.
  expect(map.last?.points).toHaveLength(4);
  expect(cards()).toEqual([
    "Amber Gym900↑ +50.0%Gym",
    "Cedar Gym600↓ -25.0%Gym",
    "Birch Hotel300Hotel",
  ]);
  const verdicts = [...document.querySelectorAll(".city-change")].map((each) =>
    each.getAttribute("data-verdict"),
  );
  expect(verdicts).toEqual(["better", "worse"]);
  expect(document.querySelector("[data-plain]")).toBeNull();
});

/** Every street map names who made it, in words, each with a link. */
const credited = (within: ParentNode) => {
  const credit = within.querySelector(".city-credit");
  expect(credit?.textContent).toBe("Protomaps © OpenStreetMap");
  expect(
    [...(credit?.querySelectorAll("a") ?? [])].map((link) => [
      link.textContent,
      link.getAttribute("href"),
    ]),
  ).toEqual([
    ["Protomaps", "https://protomaps.com"],
    ["© OpenStreetMap", "https://openstreetmap.org/copyright"],
  ]);
};
it("credits both makers of the map, on the page and in full screen", async () => {
  Object.defineProperty(HTMLElement.prototype, "showPopover", {
    configurable: true,
    value: () => undefined,
  });
  try {
    await show();
    credited(document);
    await press("Full screen");
    credited(document.querySelector("[data-fills-screen]") ?? document);
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
  }
});

it("follows the map: the list is the land in view after each move", async () => {
  await show();
  await act(async () => {
    map.last?.onBounds(PORTO);
    await Promise.resolve();
  });
  expect(cards()).toEqual(["Dune Padel500Padel"]);
  expect(document.body.textContent).toContain("1 in view");
});

it("flies to a chosen place and keeps it in the address", async () => {
  const { router } = await show();
  await set("City", "Porto");
  expect(map.shown).toEqual([PORTO]);
  expect(router.state.location.search).toMatchObject({ map_place: "Porto" });
  expect(cards()).toEqual(["Dune Padel500Padel"]);
});

it("opens on the place the address names", async () => {
  await show(VISITED, { address: "?map_place=Porto" });
  expect(map.last?.start).toEqual(PORTO);
});

it("opens on every point where the page says so, until the reader picks a place", async () => {
  await show(VISITED, { opens: "everywhere" });
  expect((named("City") as HTMLSelectElement).value).toBe("everywhere");
  expect(map.last?.start).toEqual(fitBounds(VISITED, 0.03));
  await set("City", "Porto");
  expect(map.shown).toEqual([PORTO]);
});

it("fills the map with one city's points when they all lie in a listed place", async () => {
  const lisbon = VISITED.slice(0, 3);
  await show(lisbon, { opens: "everywhere" });
  expect(map.last?.start).toEqual(fitBounds(lisbon, 0.03));
});

it("opens a small card for a point with no page and no parts", async () => {
  wide();
  await show(VISITED, { linked: false });
  expect(document.querySelector("[data-brief]")).toBeNull();
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>("[data-map-list] button")
      ?.click();
    await Promise.resolve();
  });
  await settle();
  expect(document.querySelector(".city[data-brief] h3")?.textContent).toBe(
    "Amber Gym",
  );
  // It says the type, which the list said too.
  expect(document.querySelector(".city-open-kind")?.textContent).toBe("Gym");
  await press("Back to the list");
  expect(document.querySelector("[data-brief]")).toBeNull();
});

it("opens on every point when the address names another map's place", async () => {
  await show(VISITED, { opens: "everywhere", address: "?map_place=Madrid" });
  expect((named("City") as HTMLSelectElement).value).toBe("everywhere");
});

it("goes to where the points are when the filters leave the place empty", async () => {
  await show([store("4", "Dune Padel", 500, "porto", "padel")]);
  expect(map.last?.start).toEqual(PORTO);
  expect((named("City") as HTMLSelectElement).value).toBe("Porto");
});

it("shows all remaining points when a filter empties every named place", async () => {
  const away = { ...store("8", "Elm Gym", 400), latitude: 45 };
  await show([away], { address: "?map_place=Porto" });
  expect(map.last?.start).toEqual(fitBounds([away]));
  expect((named("City") as HTMLSelectElement).value).toBe("everywhere");
  expect(cards()).toHaveLength(1);
});

it("draws no world when no metric has a place to show", async () => {
  await show([], { drawn: "[data-empty-state]" });
  expect(document.querySelector("[data-streets], [data-plain]")).toBeNull();
  expect(document.querySelector("[data-empty-state]")?.textContent).toBe(
    "Nothing in this period",
  );
});

it("says a metric did not load, not that there is nothing to show", async () => {
  const failed = (client: QueryClient) => {
    const { queryKey } = mapQuery(RATING, INPUTS, FILTERS, null, "current");
    client.removeQueries({ queryKey });
    client.setQueryDefaults(queryKey, { retry: false, retryOnMount: false });
    client
      .getQueryCache()
      .build(client, { queryKey })
      .setState({
        status: "error",
        error: new ApiError(500, "internal", "It broke."),
        errorUpdatedAt: Date.now(),
        errorUpdateCount: 1,
        fetchStatus: "idle",
      });
  };
  await show([], { seed: failed, drawn: "[data-block-unavailable]" });
  expect(document.querySelector("[data-empty-state]")).toBeNull();
});

it("keeps the map while another of its metrics has a place", async () => {
  const none = (client: QueryClient) => {
    client.setQueryData(
      mapQuery(VISITS, INPUTS, FILTERS, null, "current").queryKey,
      answer([]),
    );
  };
  await show(VISITED, { seed: none });
  expect(document.querySelector("[data-empty-state]")).toBeNull();
});

it("gives a type that is a state its tone's colour, on the point and in the legend", async () => {
  await show(VISITED, {
    names: { "stores.store_type": { tones: { hotel: "bad" } } },
  });
  expect(map.last?.categories.get("hotel")).toBe("#993a33");
  expect(map.last?.categories.get("gym")).toBe("#336699");
});

it("narrows the map and the list to the chosen types", async () => {
  await show();
  await press("Hotel");
  expect(map.last?.points.map(({ label }) => label)).toEqual(["Birch Hotel"]);
  await press("Gym");
  expect(cards()).toHaveLength(3);
  expect(named("Gym").getAttribute("aria-pressed")).toBe("true");
});

it("searches every place, not only the land in view", async () => {
  await show();
  await set("Search by name", "dune");
  expect(cards()).toEqual(["Dune Padel500Padel"]);
  expect(document.body.textContent).toContain("1 found");
  await press("Clear the search");
  expect(cards()).toHaveLength(3);
});

it("sorts by another metric, either way", async () => {
  await show();
  await set("Sort by", "1");
  expect(cards().map((card) => card.slice(0, 5))).toEqual([
    "Cedar",
    "Birch",
    "Amber",
  ]);
  expect(cards()[0]).toContain("4.0");
  await press("Highest first");
  expect(cards()[0]).toContain("Amber");
  expect(map.last?.lowest).toBe(true);
});

const escape = async (from: Element = document.body) => {
  await act(async () => {
    from.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await Promise.resolve();
  });
  await settle();
};
const city = () => document.querySelector(".city");

it("grows to the whole screen and back, as the same map", async () => {
  const request = vi.fn(function (this: Element) {
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: this,
    });
    document.dispatchEvent(new Event("fullscreenchange"));
    return Promise.resolve();
  });
  const exit = vi.fn(() => {
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: null,
    });
    document.dispatchEvent(new Event("fullscreenchange"));
    return Promise.resolve();
  });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: request,
  });
  Object.defineProperty(document, "exitFullscreen", {
    configurable: true,
    value: exit,
  });
  try {
    await show();
    await press("Hotel");
    const streets = document.querySelector("[data-streets]");
    await press("Full screen");
    expect(request.mock.contexts).toEqual([city()]);
    expect(city()?.hasAttribute("data-fills-screen")).toBe(true);
    expect(document.querySelector("[data-streets]")).toBe(streets);
    expect(cards()).toEqual(["Birch Hotel300Hotel"]);
    await press("Leave full screen");
    expect(exit).toHaveBeenCalledOnce();
    expect(city()?.hasAttribute("data-fills-screen")).toBe(false);
    expect(document.querySelector("[data-streets]")).toBe(streets);
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
    Reflect.deleteProperty(document, "exitFullscreen");
    Reflect.deleteProperty(document, "fullscreenElement");
  }
});

it("fills the window where the browser has no full screen, until Escape", async () => {
  const shown = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "showPopover", {
    configurable: true,
    value: shown,
  });
  try {
    const behind = document.body.appendChild(document.createElement("button"));
    await show();
    await press("Full screen");
    expect(shown.mock.contexts).toEqual([city()]);
    expect(city()?.hasAttribute("data-fills-screen")).toBe(true);
    // Nothing behind the map takes the focus.
    act(() => {
      behind.focus();
    });
    expect(document.activeElement).toBe(named("Leave full screen"));
    behind.remove();
    // Escape in a dialog over the map closes the dialog alone.
    const dialog = document.body.appendChild(document.createElement("dialog"));
    await escape(dialog);
    dialog.remove();
    expect(city()?.hasAttribute("data-fills-screen")).toBe(true);
    // Escape clears a search first.
    await set("Search by name", "amber");
    await escape(named("Search by name"));
    expect(cards()).toHaveLength(3);
    expect(city()?.hasAttribute("data-fills-screen")).toBe(true);
    await escape(named("Search by name"));
    expect(city()?.hasAttribute("data-fills-screen")).toBe(false);
    expect(city()?.hasAttribute("popover")).toBe(false);
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
  }
});

it("filters by any metric's range", async () => {
  await show();
  const list = document.querySelector(".city-scroll");
  if (list) list.scrollTop = 400;
  await press("Filters");
  // Else the sliders open above what is in sight.
  expect(list?.scrollTop).toBe(0);
  await set("Lowest Store rating", "1");
  expect(cards().map((card) => card.slice(0, 5))).toEqual(["Cedar", "Birch"]);
  expect(named("Filters, 1 on")).toBeDefined();
});

/** The number is refused to this reader, as the api answers it. */
const withhold = (ref: typeof VISITS) => (client: QueryClient) => {
  for (const period of ["current", "comparison"] as const) {
    const { queryKey } = mapQuery(ref, INPUTS, FILTERS, null, period);
    client.removeQueries({ queryKey });
    client.setQueryDefaults(queryKey, { retry: false });
    client
      .getQueryCache()
      .build(client, { queryKey })
      .setState({
        status: "error",
        error: new ApiError(403, "masked_field_use", "You may not see it."),
        errorUpdatedAt: Date.now(),
        errorUpdateCount: 1,
        fetchStatus: "idle",
      });
  }
};
const sorts = () =>
  [...(named("Sort by") as HTMLSelectElement).options].map(({ text }) => text);

it("leaves out a metric the reader may not see, and opens on the next", async () => {
  await show(VISITED, { seed: withhold(VISITS) });
  expect(sorts()).toEqual(["Store rating"]);
  expect(cards()[0]).toContain("4.0");
});

const MIX = { by: "products.category", label: "Buys more of" };
/** A block wide enough for the list to stand beside the map. */
const wide = () =>
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);

const mixed = (masked = false): MixAnswer => ({
  mixes: mixesOf(
    VISITED.flatMap((point) => [
      {
        place: placeOf(point),
        part: "shoes",
        value: point.key === "1" ? 9 : 2,
      },
      { place: placeOf(point), part: "apparel", value: 5 },
    ]),
  ),
  parts: ["apparel", "shoes"],
  capped: false,
  masked,
  csv: null,
  data: { columns: [], rows: [] },
});

it("shows what each place has more of, and every part's difference in an open one", async () => {
  wide();
  await show(VISITED, { mix: mixed() });
  // A few choices on a map without types stand as buttons on it.
  expect(
    [...document.querySelectorAll(".city-switch button")].map(
      ({ textContent }) => textContent,
    ),
  ).toEqual(["Number of store visits", "Store rating", "Buys more of"]);
  await press("Buys more of");
  expect(map.last?.points.map(({ key, category }) => [key, category])).toEqual([
    ["1", "shoes"],
    ["2", "apparel"],
    ["3", "apparel"],
    ["4", "apparel"],
  ]);
  expect([...(map.last?.categories.keys() ?? [])]).toEqual([
    "apparel",
    "shoes",
  ]);
  // What stands out is named before how much it does.
  expect(cards()[0]).toMatch(/Amber GymShoes \+\d/u);
  // The comparison belongs to the metrics, not to what stands out.
  expect(cards()[0]).not.toContain("%");
  await act(async () => {
    const [first] = map.last?.points ?? [];
    if (first !== undefined) map.last?.onOpen(first);
    await Promise.resolve();
  });
  await settle();
  const rows = [...document.querySelectorAll(".city-mix li")];
  expect(rows).toHaveLength(2);
  // Every number stands under a heading, and the parts say it once.
  expect(document.querySelector(".city-mix-head")?.textContent).toBe(
    "Number of store visitsSharevs all places",
  );
  expect(document.querySelector(".city-open-value")).toBeNull();
  expect(rows[0]?.textContent).toMatch(/Shoes.*\+\d/u);
  expect(rows[1]?.textContent).toMatch(/Apparel.*-\d/u);
});

it("says how much each point rests on, and compares none that rests on too little", async () => {
  wide();
  const count = {
    metric: VISITS,
    label: "visits",
    at_least: 400,
  };
  await show(VISITED, { mix: mixed(), count });
  // An amount is as small as it looks, so it always shows.
  expect(cards().at(-1)).toContain("Birch Hotel300");
  expect(cards().at(-1)).toContain("300 visits");
  await press("Store rating");
  expect(cards().at(-1)).toContain("Birch HotelToo few to compare");
  expect(cards().at(-1)).toContain("300 visits");
  await press("Buys more of");
  const birch = map.last?.points.find(({ key }) => key === "2");
  expect(birch).toMatchObject({ category: null, value: null });
  expect(cards().at(-1)).toContain("Too few to compare");
  await act(async () => {
    if (birch !== undefined) map.last?.onOpen(birch);
    await Promise.resolve();
  });
  await settle();
  expect(document.querySelectorAll(".city-mix li")).toHaveLength(0);
  expect(document.querySelector(".city-mix-few")?.textContent).toBe(
    "Too few visits to compare",
  );
});

it("gives the metric that counts no button of its own, and keeps it as a filter", async () => {
  wide();
  const count = { metric: RATING, label: "stars", at_least: 1 };
  await show(VISITED, { mix: mixed(), count });
  expect(
    [...document.querySelectorAll(".city-switch button")].map(
      ({ textContent }) => textContent,
    ),
  ).toEqual(["Number of store visits", "Buys more of"]);
  expect(sorts()).toEqual(["Number of store visits", "Buys more of"]);
  expect(cards()[0]).toContain("stars");
  await press("Filters");
  expect(named("Lowest Store rating")).toBeDefined();
});

it("offers the same choices as a menu where the buttons would be cut", async () => {
  await show(VISITED, { mix: mixed() });
  expect(document.querySelector(".city-switch")).toBeNull();
  const menu = document.querySelector<HTMLSelectElement>(".city-pick select");
  expect([...(menu?.options ?? [])].map(({ text }) => text)).toEqual([
    "Number of store visits",
    "Store rating",
    "Buys more of",
  ]);
});

it("pictures a place only by its photo or its type", async () => {
  wide();
  const cities = VISITED.map((point) => ({ ...point, category: null }));
  await show(cities, { mix: mixed() });
  expect(document.querySelector(".city-photo")).toBeNull();
  expect(map.last?.sized).toBe(true);
  await press("Store rating");
  expect(map.last?.sized).toBe(false);
  await press("Buys more of");
  expect(document.querySelector(".city-photo[data-small]")).not.toBeNull();
});

it("offers no mix to a reader who sees its parts masked", async () => {
  await show(VISITED, { mix: mixed(true) });
  expect(document.body.textContent).not.toContain("Buys more of");
});

it("goes back to the metric before when the chosen one is refused", async () => {
  await show(VISITED, { seed: withhold(RATING) });
  await set("Sort by", "1");
  expect(sorts()).toEqual(["Number of store visits"]);
  expect(cards()[0]).toContain("900");
  expect(document.querySelector(".city-problem")).toBeNull();
});

it("keeps an end without a limit open when the numbers change, and clears every filter", async () => {
  const { client } = await show();
  await press("Filters");
  await set("Highest Number of store visits", "1");
  expect(cards().map((card) => card.slice(0, 5))).toEqual(["Birch"]);
  await act(async () => {
    client.setQueryData(
      mapQuery(VISITS, INPUTS, FILTERS, null, "current").queryKey,
      answer([store("1", "Amber Gym", 5), store("3", "Cedar Gym", 9000)]),
    );
    await Promise.resolve();
  });
  await settle();
  // 5 is under the old lowest value, which the reader never set as a limit.
  expect(cards().map((card) => card.slice(0, 5))).toEqual(["Amber"]);
  await press("Clear filters");
  expect(cards()).toHaveLength(2);
});

it("keeps a limit in sight when one value is left, so it can be cleared", async () => {
  const { client } = await show();
  await press("Filters");
  await set("Highest Number of store visits", "1");
  await act(async () => {
    client.setQueryData(
      mapQuery(VISITS, INPUTS, FILTERS, null, "current").queryKey,
      answer([store("1", "Amber Gym", 700)]),
    );
    await Promise.resolve();
  });
  await settle();
  expect(cards()).toHaveLength(0);
  expect(named("Highest Number of store visits")).toBeDefined();
  await press("Clear filters");
  expect(cards()).toHaveLength(1);
});

it("counts a point left out of a cut answer as low, not as missing", async () => {
  await show(VISITED, {
    seed: (client) => {
      client.setQueryData(
        mapQuery(RATING, INPUTS, FILTERS, null, "current").queryKey,
        answer([store("1", "Amber Gym", 5), store("2", "Birch Hotel", 4)], {
          label: "Store rating",
          format: "0.0",
          capped: true,
        }),
      );
    },
  });
  await press("Filters");
  await set("Highest Store rating", "0");
  expect(cards().map((card) => card.slice(0, 5))).toEqual(["Cedar", "Birch"]);
  await press("Clear filters");
  await set("Lowest Store rating", "1");
  expect(cards().map((card) => card.slice(0, 5))).toEqual(["Amber"]);
});

it("does not reopen by itself a point the filters closed", async () => {
  await show();
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>("[data-map-list] button")
      ?.click();
    await Promise.resolve();
  });
  await settle();
  expect(map.last?.open?.label).toBe("Amber Gym");
  await press("Hotel");
  expect(map.last?.open).toBeNull();
  await press("Hotel");
  expect(map.last?.open).toBeNull();
  expect(cards()).toHaveLength(3);
});

it("opens a point beside the map with a way to its own page, and goes back", async () => {
  await show(VISITED, {
    seed: (client) => {
      client.setQueryData(pageQuery("stores/3").queryKey, {
        ...PAGE,
        path: "stores/3",
        sections: [],
      });
    },
  });
  await act(async () => {
    document
      .querySelectorAll<HTMLButtonElement>("[data-map-list] button")[1]
      ?.click();
    await Promise.resolve();
  });
  await settle();
  expect(document.querySelector(".city-back h3")?.textContent).toBe(
    "Cedar Gym",
  );
  expect(map.last?.open?.label).toBe("Cedar Gym");
  // The page's own code loads the first time a point is opened.
  await vi.waitFor(
    async () => {
      await settle();
      expect(named("Open the full page").getAttribute("href")).toBe(
        "/pages/stores/3",
      );
    },
    { timeout: 20_000 },
  );
  await press("Back to the list");
  expect(cards()).toHaveLength(3);
  expect(map.last?.open).toBeNull();
  // The map goes back too, or the list would hold the opened point alone.
  expect(map.shown.at(-1)).toBe("back");
  // The keyboard goes on from the card it left.
  expect(document.activeElement?.textContent).toContain("Cedar Gym");
});

it("reads nothing for a point whose page takes one value while the address holds two", async () => {
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  const key = pageReadQuery("stores/3", {}, null, null).queryKey.slice(0, 3);
  const open = async (teams: string[]) => {
    const { client } = await show(VISITED, {
      address: `?team=${encodeURIComponent(JSON.stringify(teams))}`,
      seed: (each) => {
        // The harness reads nothing by itself; the panel's read may start.
        each.setQueryDefaults(key, { enabled: true });
        each.setQueryData(pageQuery("stores/3").queryKey, {
          ...PAGE,
          path: "stores/3",
          sections: [],
          filters: ["team"],
          filter_definitions: [
            {
              name: "team",
              kind: "dimension",
              dimension: "orders.team",
              pick: "one",
            },
          ],
        });
      },
    });
    await act(async () => {
      document
        .querySelectorAll<HTMLButtonElement>("[data-map-list] button")[1]
        ?.click();
      await Promise.resolve();
    });
    const reads = () => client.getQueryCache().findAll({ queryKey: key });
    return {
      // The panel holds its read for the person: from here on it would start.
      ready: () =>
        reads().some(
          (query) =>
            query.queryKey.includes(personViewer("viewer")) &&
            query.getObserversCount() > 0,
        ),
      started: () =>
        reads().filter(
          ({ state }) =>
            state.fetchStatus !== "idle" || state.status !== "pending",
        ).length,
    };
  };
  const until = (check: () => void) =>
    vi.waitFor(
      async () => {
        await settle();
        check();
      },
      { timeout: 20_000 },
    );
  const words = () => document.querySelector(".city-page p")?.textContent;
  const one = await open(["North"]);
  await until(() => {
    expect(one.started()).toBe(1);
  });
  expect(words()).toBeUndefined();
  close();
  const two = await open(["North", "South"]);
  await until(() => {
    expect(words()).toBe(
      "This page shows one team at a time. Open the full page to choose.",
    );
    expect(two.ready()).toBe(true);
  });
  await settle();
  expect(two.started()).toBe(0);
});

it("keeps the plain map without stored streets, and in a browser that cannot draw them", async () => {
  await show(VISITED, { version: null });
  expect(document.querySelector("[data-plain]")).not.toBeNull();
  expect(document.querySelector("[data-streets]")).toBeNull();
  close();
  map.able = false;
  await show();
  expect(document.querySelector("[data-plain]")).not.toBeNull();
  close();
  map.able = true;
  await show();
  await act(async () => {
    map.last?.onUnable();
    await Promise.resolve();
  });
  await settle();
  expect(document.querySelector("[data-plain]")).not.toBeNull();
});

it("keeps a saved place on both halves and in the list without streets", async () => {
  const { router } = await show(VISITED, {
    version: null,
    opens: "everywhere",
    address: "?map_place=Porto",
  });
  expect(
    [...document.querySelectorAll("[data-plain]")].map((chart) =>
      chart.getAttribute("data-plain"),
    ),
  ).toEqual([JSON.stringify(PORTO), JSON.stringify(PORTO)]);
  expect(cards()).toEqual([expect.stringContaining("Dune Padel")]);
  await set("City", "everywhere");
  expect(router.state.location.search).toMatchObject({
    map_place: "everywhere",
  });
  expect(cards()).toHaveLength(VISITED.length);
});

it("uses the map's opening choice when a saved place belongs to another map", async () => {
  map.able = false;
  await show(VISITED, { opens: "everywhere", address: "?map_place=Madrid" });
  expect(cards()).toHaveLength(VISITED.length);
  close();
  await show(VISITED, { address: "?map_place=Madrid" });
  expect(cards()).toHaveLength(3);
});

it("draws the mix in a block's picture when its reader had Buys more of on", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  client.setQueryData(streetsQuery.queryKey, STREETS);
  const inputs = { ...INPUTS, mix: MIX, category: undefined, compare: false };
  for (const [ref, period] of [
    [VISITS, "current"],
    [VISITS, "comparison"],
    [RATING, "current"],
    [RATING, "comparison"],
  ] as const)
    client.setQueryData(
      mapQuery(ref, inputs, FILTERS, null, period).queryKey,
      answer(VISITED),
    );
  client.setQueryData(
    mixQuery(VISITS, inputs, FILTERS, null).queryKey,
    mixed(),
  );
  const preview = previewRoot(
    client,
    () => (
      <PreviewIdentity.Provider value="person">
        <BlockChoicesContext.Provider
          value={{ chosen: {}, pictured: { "map.0.0.metric": "mix" } }}
        >
          <BlockIdContext.Provider value="0.0">
            <MapBlock
              inputs={inputs}
              filters={FILTERS}
              parameter={null}
              width="full"
              theme="light"
            />
          </BlockIdContext.Provider>
        </BlockChoicesContext.Provider>
      </PreviewIdentity.Provider>
    ),
    "Everywhere",
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(preview.element);
      await preview.router.load();
    });
    await vi.waitFor(
      async () => {
        await settle();
        expect(
          map.last?.points.map(({ key, category }) => [key, category]),
        ).toEqual([
          ["1", "shoes"],
          ["2", "apparel"],
          ["3", "apparel"],
          ["4", "apparel"],
        ]);
      },
      { timeout: 20_000 },
    );
  } finally {
    act(() => {
      root.unmount();
    });
    client.clear();
  }
});

it("prints the saved place and its top points without controls on the plain map", async () => {
  map.able = false;
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  const inputs = { ...INPUTS, opens: "everywhere", compare: false };
  const points = Array.from({ length: 12 }, (_, index) =>
    store(String(index), "Porto shop " + String(index), index + 1, "porto"),
  );
  client.setQueryData(
    mapQuery(VISITS, inputs, FILTERS, null, "current").queryKey,
    answer([...points, store("15", "Lisbon shop", 500)]),
  );
  const preview = previewRoot(
    client,
    () => (
      <PreviewIdentity.Provider value="person">
        <MapBlock
          inputs={inputs}
          filters={FILTERS}
          parameter={null}
          width="full"
          theme="light"
        />
      </PreviewIdentity.Provider>
    ),
    "Porto",
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(preview.element);
      await preview.router.load();
    });
    await vi.waitFor(
      async () => {
        await settle();
        expect(host.querySelector("[data-plain]")).not.toBeNull();
      },
      { timeout: 20_000 },
    );
    expect(host.querySelector("[data-map] p")?.textContent).toBe("Porto");
    expect(host.textContent).toContain("12 points in view");
    expect(host.textContent).toContain("Top 10 by Number of store visits");
    expect(host.textContent).not.toContain("Lisbon shop");
    expect(host.querySelectorAll("[data-map-list] li")).toHaveLength(10);
    expect(host.querySelector("button, select, a")).toBeNull();
  } finally {
    act(() => {
      root.unmount();
    });
    client.clear();
  }
});

const panel = () => document.querySelector<HTMLElement>(".city-panel");

it("folds the list away beside the map, and a point on the map brings it back", async () => {
  const width = vi
    .spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockReturnValue(1000);
  try {
    await show();
    const open = map.last?.padding.left ?? 0;
    await press("Hide the list");
    expect(panel()?.hasAttribute("inert")).toBe(true);
    expect(map.last?.padding.left).toBeLessThan(open);
    await act(async () => {
      const birch = VISITED[1];
      if (birch) map.last?.onOpen(birch);
      await Promise.resolve();
    });
    await settle();
    expect(panel()?.hasAttribute("inert")).toBe(false);
    expect(map.last?.padding.left).toBe(open);
    expect(map.shown).toEqual(["Birch Hotel"]);
  } finally {
    width.mockRestore();
  }
});

it("opens the list on a narrow block at its search, and raises it for whoever goes in", async () => {
  const height = vi
    .spyOn(HTMLElement.prototype, "clientHeight", "get")
    .mockReturnValue(600);
  try {
    await show();
    const sheet = () =>
      document
        .querySelector<HTMLElement>("[data-map]")
        ?.style.getPropertyValue("--sheet");
    expect(sheet()).toBe("86px");
    expect(map.last?.padding.bottom).toBe(110);
    await press("Show the list");
    expect(sheet()).toBe("300px");
    await press("Hide the list");
    expect(sheet()).toBe("86px");
    await act(async () => {
      named("Sort by").focus();
      await Promise.resolve();
    });
    expect(sheet()).toBe("300px");
    await act(async () => {
      named("Search by name").focus();
      await Promise.resolve();
    });
    expect(sheet()).toBe("526px");
    // Lowered again by hand, the search keeps the focus.
    await press("Hide the list");
    await press("Search by name");
    expect(sheet()).toBe("526px");
    await press("Hide the list");
    await set("Search by name", "birch");
    expect(sheet()).toBe("526px");
  } finally {
    height.mockRestore();
  }
});

it("moves a phone's types into its risen list, so the map keeps its room", async () => {
  await show();
  const types = () =>
    [...document.querySelectorAll(".city-chips:not([data-away])")].map(
      (each) => (each.closest(".city-head") === null ? "map" : "list"),
    );
  expect(types()).toEqual(["map"]);
  await press("Show the list");
  expect(types()).toEqual(["list"]);
  // Only what floats over the map counts as covering it.
  expect(document.querySelector(".city-head [data-choices]")).toBeNull();
  await press("Hide the list");
  expect(types()).toEqual(["map"]);
});

it("keeps the keyboard at the picker when it closes a point", async () => {
  await show();
  await press(cards()[0] ?? "");
  expect(map.last?.open?.label).toBe("Amber Gym");
  act(() => {
    named("City").focus();
  });
  await set("City", "Porto");
  expect(map.last?.open).toBeNull();
  expect(document.activeElement).toBe(named("City"));
});

it("stays where it is when the address names another map's place", async () => {
  const { router } = await show(VISITED, { address: "?map_place=Porto" });
  await act(async () => {
    await router.navigate({
      to: ".",
      search: (before: Record<string, unknown>) => ({
        ...before,
        map_place: "Madrid",
      }),
    });
  });
  await settle();
  expect((named("City") as HTMLSelectElement).value).toBe("Porto");
});

it("prints the place, the metric, every number and what is left out as plain text", async () => {
  const nothing = () => undefined;
  const props: CityProps = {
    tiles: STREETS,
    places: INPUTS.places,
    asked: "Lisbon",
    opensEverywhere: false,
    onPlace: nothing,
    points: VISITED,
    capped: false,
    categories: new Map([["gym", "#336699"]]),
    metrics: [
      {
        value: "0",
        name: "Number of store visits",
        text: String,
        values: undefined,
        capped: false,
        failed: false,
      },
    ],
    chosen: "0",
    drawn: "0",
    busy: false,
    onMetric: nothing,
    onFilters: nothing,
    changeOf: () => null,
    views: ["points", "clusters"],
    photos: new Map(),
    onListed: nothing,
    notes: "2 points have no usable latitude.",
    actions: null,
    page: null,
    still: true,
    onUnable: nothing,
  };
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => {
    root.render(<City {...props} />);
  });
  await settle();
  // print.css hides these, whatever they say.
  for (const pressed of host.querySelectorAll(
    "button, select, input, label:has(select, input)",
  ))
    pressed.remove();
  credited(host);
  const text = host.textContent;
  for (const said of [
    "Lisbon",
    "Number of store visits",
    "3 in view",
    "2 points have no usable latitude.",
    "Amber Gym900",
    "Cedar Gym600",
    "Birch Hotel300",
  ])
    expect(text).toContain(said);
  act(() => {
    root.unmount();
  });
});
