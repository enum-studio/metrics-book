import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { type Bounds, type MapPoint } from "../../../charts/map-layout";
import { meQuery } from "../../../shell/theme";
import { pageQuery, type Page } from "../../data";
import { pageFilters, trendComparisonName } from "../../filters";
import { close, csvLink, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { mapHeatOf } from "@metrics-book/charts/page-queries";
import { heatQuery, mapPoints, mapQuery, type MapAnswer } from "./data";

// ECharts needs a real layout, so the chart is a stand-in that shows what
// the block hands it; the chart's own option is proved in charts/map.test. The
// stand-in reports the view as the real one does when it draws, and its button
// stands for the reader zooming in on the first point.
vi.mock("../../../charts/map", async () => {
  const { useEffect } = await import("react");
  return {
    heatRamp: () => ["aliceblue", "slategray", "navy"],
    default: (props: {
      points: readonly MapPoint[];
      view: string;
      colour: string;
      categories: readonly string[];
      label: string;
      format: (value: MapPoint["value"]) => string;
      onBounds?: (bounds: Bounds | null) => void;
      heat?: readonly MapPoint[];
    }) => {
      const { onBounds, points, view, colour } = props;
      useEffect(() => {
        onBounds?.(null);
      }, [onBounds, points, view, colour]);
      return (
        <div
          data-chart
          data-view={props.view}
          data-colour={props.colour}
          data-label={props.label}
          data-heat={props.heat?.map(({ key }) => key).join("|") ?? "none"}
          data-categories={props.categories.join("|")}
          data-points={props.points
            .map((point) => `${point.label}=${props.format(point.value)}`)
            .join("|")}
        >
          <button
            type="button"
            data-zoom
            onClick={() => {
              const first = points[0];
              if (first !== undefined)
                onBounds?.({
                  west: first.longitude - 0.001,
                  east: first.longitude + 0.001,
                  north: first.latitude + 0.001,
                  south: first.latitude - 0.001,
                });
            }}
          >
            Zoom in
          </button>
        </div>
      );
    },
  };
});

// The page opens through the whole app, which is slow on a busy machine.
vi.setConfig({ testTimeout: 60000 });

afterEach(close);

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const VISITS = { dataset: "shop", metric: "number_of_store_visits" };
const CONVERSION = { dataset: "shop", metric: "store_conversion_rate" };
const INPUTS = {
  points: "stores.location_id",
  latitude: "stores.latitude",
  longitude: "stores.longitude",
  label: "stores.store_name",
  category: "stores.store_type",
  metrics: [VISITS, CONVERSION],
  views: ["points", "clusters"],
  link: "stores/[location_id]",
};

const point = (
  key: string,
  value: MapPoint["value"],
  category: string | null = "Flagship",
): MapPoint => ({
  key,
  label: `Store ${key}`,
  latitude: 55 + Number(key) / 100,
  longitude: 12 + Number(key) / 100,
  category,
  value,
});

const answer = (
  points: MapPoint[],
  extra: Partial<MapAnswer> = {},
): MapAnswer => ({
  points,
  missing: 0,
  capped: false,
  label: "Number of store visits",
  format: "#,##0",
  direction: null,
  dated: true,
  amount: true,
  csv: "/api/v1/query-results/map.csv",
  data: { columns: [], rows: [] },
  ...extra,
});

/** Lets the lazy chart and the queries settle. */
const settle = async () => {
  for (let round = 0; round < 3; round++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};

const show = async (
  inputs: Readonly<Record<string, unknown>>,
  seed: (client: QueryClient) => void,
) => {
  const opened = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ map: inputs }] }] as Page["sections"],
    });
    seed(client);
  });
  await settle();
  return opened;
};

const seed =
  (
    inputs: Readonly<Record<string, unknown>>,
    answers: Partial<Record<string, MapAnswer>>,
  ) =>
  (client: QueryClient) => {
    for (const [name, data] of Object.entries(answers)) {
      const [metric, period] = name.split(":");
      const ref = metric === "store_conversion_rate" ? CONVERSION : VISITS;
      client.setQueryData(
        mapQuery(
          ref,
          inputs,
          FILTERS,
          null,
          period === "comparison" ? "comparison" : "current",
        ).queryKey,
        data,
      );
    }
  };

const chart = () => {
  const found = document.querySelector("[data-chart]");
  if (found === null) throw new Error("no chart");
  return found;
};
const listed = () =>
  [...document.querySelectorAll("[data-map-list] li")].map((item) =>
    item.textContent.trim(),
  );
const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (each) => each.textContent === name,
  );
  if (found === undefined) throw new Error(`Missing button ${name}`);
  return found;
};
const click = async (name: string) => {
  await act(async () => {
    button(name).click();
    await Promise.resolve();
  });
  await settle();
};

it("draws the first metric's points and lists the top ten in view, never a total", async () => {
  const points = Array.from({ length: 12 }, (_, index) =>
    point(String(index + 1), (index + 1) * 100),
  );
  await show(
    INPUTS,
    seed(INPUTS, {
      "number_of_store_visits:current": answer(points, { missing: 3 }),
    }),
  );
  expect(chart().getAttribute("data-view")).toBe("points");
  expect(chart().getAttribute("data-colour")).toBe("value");
  expect(chart().getAttribute("data-points")).toContain("Store 12=1,200");
  expect(document.body.textContent).toContain("12 points in view");
  expect(listed()).toHaveLength(10);
  expect(listed()[0]).toBe("Store 12Flagship1,200");
  expect(listed()[9]).toBe("Store 3Flagship300");
  // Each listed point opens its entity page, as a click on the map does.
  const link = document.querySelector("[data-map-list] a");
  expect(link?.getAttribute("href")).toBe("/pages/stores/12");
  expect(document.querySelector("[data-map-note]")?.textContent).toBe(
    "3 points have no usable latitude or longitude and are not on the map.",
  );
  expect(csvLink()).toBe("/api/v1/query-results/map.csv");
  // The sum of the twelve points, 7,800, is no number a metric promises.
  const text = document.querySelector("[data-block=map]")?.textContent;
  expect(text).not.toContain("7,800");
  expect(text).not.toContain("not built yet");
  // The list reaches every point in view from the keyboard.
  await click("Show every point in view");
  expect(listed()).toHaveLength(12);
});

it("opens the entity page of a key with a colon, a slash and a space", async () => {
  await show(INPUTS, (client) => {
    seed(INPUTS, {
      "number_of_store_visits:current": answer([
        { ...point("12", 100), key: "AE:12/3 b" },
      ]),
    })(client);
  });
  expect(
    document.querySelector("[data-map-list] a")?.getAttribute("href"),
  ).toBe("/pages/stores/AE%3A12%252F3%20b");
});

it("picks a metric, the category and a view with buttons", async () => {
  await show(
    INPUTS,
    seed(INPUTS, {
      "number_of_store_visits:current": answer([
        point("1", 100),
        point("2", 50, "Outlet"),
      ]),
      "store_conversion_rate:current": answer(
        [point("1", 4.5), point("2", 3)],
        {
          label: "Store conversion rate",
          format: "0.0",
        },
      ),
    }),
  );
  expect(
    [...document.querySelectorAll('[aria-label="Show"] button')].map((each) => [
      each.textContent,
      each.getAttribute("aria-pressed"),
    ]),
  ).toEqual([
    ["Number of store visits", "true"],
    ["Store conversion rate", "false"],
    ["Store type", "false"],
  ]);
  await click("Store conversion rate");
  expect(chart().getAttribute("data-points")).toBe("Store 1=4.5|Store 2=3.0");
  await click("Store type");
  expect(chart().getAttribute("data-colour")).toBe("category");
  expect(chart().getAttribute("data-points")).toBe("Store 1=100|Store 2=50");
  await click("Clusters");
  expect(chart().getAttribute("data-view")).toBe("clusters");
});

it("names a point's stored label and category, and keeps its key", async () => {
  await show(
    INPUTS,
    seed(INPUTS, {
      "number_of_store_visits:current": answer([
        { ...point("1", 100, "pop_up"), label: "harbour_front" },
        // Without a name a point shows its key, an id here.
        { ...point("2", 50), key: "st_2", label: "st_2" },
      ]),
      "store_conversion_rate:current": answer([]),
    }),
  );
  expect(chart().getAttribute("data-points")).toBe("Harbour Front=100|st_2=50");
  const link = document.querySelector("a[href='/pages/stores/1']");
  expect(link?.textContent).toBe("Harbour Front");
  expect(document.body.textContent).toContain("Pop Up");
  expect(document.body.textContent).not.toContain("pop_up");
});

it("splits the map into the period and its comparison when it compares", async () => {
  const inputs = { ...INPUTS, compare: true };
  await show(
    inputs,
    seed(inputs, {
      "number_of_store_visits:current": answer([point("1", 100)]),
      "number_of_store_visits:comparison": answer([point("1", 80)]),
    }),
  );
  expect(
    [...document.querySelectorAll("figcaption")].map(
      (each) => each.textContent,
    ),
  ).toEqual(["This period", trendComparisonName("day", FILTERS.compare)]);
  expect(
    [...document.querySelectorAll("[data-chart]")].map((each) =>
      each.getAttribute("data-points"),
    ),
  ).toEqual(["Store 1=100", "Store 1=80"]);
});

it("shows a text metric's values as text without sizing its points", async () => {
  const inputs = { ...INPUTS, metrics: [VISITS], category: undefined };
  await show(
    inputs,
    seed(inputs, {
      "number_of_store_visits:current": answer(
        [point("1", "2026-11-02"), point("2", null)],
        { label: "Last store visit", format: null },
      ),
    }),
  );
  expect(chart().getAttribute("data-points")).toBe(
    "Store 1=2026-11-02|Store 2=No value",
  );
  expect(listed()).toEqual([
    "Store 1Flagship2026-11-02",
    "Store 2FlagshipNo value",
  ]);
  expect(document.querySelector('[aria-label="Show"]')).toBeNull();
});

it("says so when no point has a place", async () => {
  await show(
    INPUTS,
    seed(INPUTS, {
      "number_of_store_visits:current": answer([], {
        missing: 1,
        data: { columns: [], rows: [[1, null, null]] },
      }),
    }),
  );
  // It has a row, so the period is not why nothing is drawn.
  expect(document.querySelector("[data-empty-state]")?.textContent).toBe(
    "No points to show",
  );
  expect(document.querySelector("[data-map-note]")?.textContent).toBe(
    "1 point has no usable latitude or longitude and is not on the map.",
  );
  // There are no rows to download.
  expect(csvLink()).toBeUndefined();
});

it("reads rows into points, leaving out and counting those without a place", () => {
  const fields = {
    key: "location_id",
    latitude: "latitude",
    longitude: "longitude",
    label: "store_name",
    value: "number_of_store_visits",
  };
  expect(
    mapPoints(fields, {
      fields: [
        "location_id",
        "latitude",
        "longitude",
        "store_name",
        "number_of_store_visits",
      ],
      records: [
        ["a", "55.6", "12.5", "Amber", "1200"],
        ["b", null, "12.5", "Birch", "10"],
        ["c", "", "12.5", "Cedar", "10"],
        ["d", "95", "12.5", "Dune", "10"],
        ["e", 1, 2, "", "closed"],
      ],
    }),
  ).toEqual({
    points: [
      {
        key: "a",
        label: "Amber",
        latitude: 55.6,
        longitude: 12.5,
        category: null,
        value: 1200,
      },
      {
        key: "e",
        label: "e",
        latitude: 1,
        longitude: 2,
        category: null,
        value: "closed",
      },
    ],
    missing: 3,
  });
});

it("lists every point again when a new view or metric redraws the map", async () => {
  await show(
    INPUTS,
    seed(INPUTS, {
      "number_of_store_visits:current": answer([
        point("1", 100),
        point("20", 50),
      ]),
      "store_conversion_rate:current": answer(
        [point("1", 4.5), point("20", 3)],
        {
          label: "Store conversion rate",
          format: "0.0",
        },
      ),
    }),
  );
  expect(document.body.textContent).toContain("2 points in view");
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-zoom]")?.click();
    await Promise.resolve();
  });
  expect(document.body.textContent).toContain("1 point in view");
  await click("Clusters");
  expect(document.body.textContent).toContain("2 points in view");
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-zoom]")?.click();
    await Promise.resolve();
  });
  expect(document.body.textContent).toContain("1 point in view");
  await click("Store conversion rate");
  expect(document.body.textContent).toContain("2 points in view");
});

it("gives a split map's halves one set of categories, so a colour stays with its category", async () => {
  const inputs = { ...INPUTS, compare: true };
  await show(
    inputs,
    seed(inputs, {
      "number_of_store_visits:current": answer([point("1", 100, "Outlet")]),
      "number_of_store_visits:comparison": answer([
        point("1", 80, "Flagship"),
        point("2", 60, "Outlet"),
      ]),
    }),
  );
  expect(
    [...document.querySelectorAll("[data-chart]")].map((each) =>
      each.getAttribute("data-categories"),
    ),
  ).toEqual(["Flagship|Outlet", "Flagship|Outlet"]);
});

it("keeps two points that share a key apart in the list", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await show(
    INPUTS,
    seed(INPUTS, {
      "number_of_store_visits:current": answer([
        point("1", 100),
        { ...point("2", 50), key: "1" },
      ]),
    }),
  );
  expect(listed()).toHaveLength(2);
  expect(
    errors.mock.calls.some((call) => String(call[0]).includes("same key")),
  ).toBe(false);
  errors.mockRestore();
});

it("tells an anonymous reader the map holds only the points a table gives them", async () => {
  await show(INPUTS, (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "Public demo",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
    client.setQueryData(
      mapQuery(
        VISITS,
        INPUTS,
        FILTERS,
        null,
        "current",
        undefined,
        undefined,
        true,
      ).queryKey,
      answer([point("1", 100), point("2", 50)], { capped: true }),
    );
  });
  expect(document.querySelector("[data-map-note]")?.textContent).toBe(
    "The public demo shows the 2 points with the highest Number of store visits. Narrow the period or a filter to see the rest.",
  );
  // The count is a lower bound, since the answer was cut.
  expect(document.querySelector("[data-map-list] p")?.textContent).toBe(
    "At least 2 points in view",
  );
  expect(document.querySelector("[data-map-list] h4")?.textContent).toBe(
    "Top 2 by Number of store visits",
  );
});

const HEATED = {
  ...INPUTS,
  heat: {
    points: "customers.customer_id",
    latitude: "customers.latitude",
    longitude: "customers.longitude",
    metric: "shop.number_of_customers",
  },
};
const seedHeat = (heat: MapAnswer) => (client: QueryClient) => {
  const found = mapHeatOf(HEATED);
  if (found === null) throw new Error("no heat");
  client.setQueryData(
    heatQuery(found, FILTERS, null, undefined, undefined, false).queryKey,
    heat,
  );
};
const heatSwitch = () => document.querySelector("[data-map-heat]");

it("lays the heat of other places under the points, and its switch takes it off and on", async () => {
  await show(HEATED, (client) => {
    seed(HEATED, {
      "number_of_store_visits:current": answer([point("1", 100)]),
    })(client);
    seedHeat(
      answer([point("7", 3), point("8", 9)], { label: "Number of customers" }),
    )(client);
  });
  expect(chart().getAttribute("data-heat")).toBe("7|8");
  // The points stay the map's own, drawn over the heat.
  expect(chart().getAttribute("data-points")).toBe("Store 1=100");
  expect(heatSwitch()?.textContent).toContain("Heat: Number of customers");
  expect(heatSwitch()?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => {
    (heatSwitch() as HTMLButtonElement).click();
    await Promise.resolve();
  });
  await settle();
  expect(chart().getAttribute("data-heat")).toBe("none");
  expect(heatSwitch()?.getAttribute("aria-pressed")).toBe("false");
});

it("draws no heat where its places are masked, says why, and keeps the points", async () => {
  await show(HEATED, (client) => {
    seed(HEATED, {
      "number_of_store_visits:current": answer([point("1", 100)]),
    })(client);
    seedHeat(
      answer([point("7", 3)], { label: "Number of customers", masked: true }),
    )(client);
  });
  expect(chart().getAttribute("data-heat")).toBe("none");
  expect(chart().getAttribute("data-points")).toBe("Store 1=100");
  expect(heatSwitch()).toBeNull();
  expect(document.querySelector("[data-map-note]")?.textContent).toContain(
    "The heat is not shown",
  );
});

it("draws a map's own points as before when their answer is masked", async () => {
  await show(
    INPUTS,
    seed(INPUTS, {
      "number_of_store_visits:current": answer([point("1", 100)], {
        masked: true,
      }),
    }),
  );
  expect(chart().getAttribute("data-points")).toBe("Store 1=100");
});

it("draws no heat and no switch on a map without one", async () => {
  await show(
    INPUTS,
    seed(INPUTS, {
      "number_of_store_visits:current": answer([point("1", 100)]),
    }),
  );
  expect(chart().getAttribute("data-heat")).toBe("none");
  expect(heatSwitch()).toBeNull();
});
