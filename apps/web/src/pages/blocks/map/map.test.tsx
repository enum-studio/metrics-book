import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { MapPoint } from "../../../charts/map-layout";
import { pageQuery, type Page } from "../../data";
import { pageFilters, trendComparisonName } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { mapPoints, mapQuery, type MapAnswer } from "./data";

// ECharts needs a real layout, so the chart is a stand-in that shows what
// the block hands it; the chart's own option is proved in charts/map.test.
vi.mock("../../../charts/map", () => ({
  default: (props: {
    points: readonly MapPoint[];
    view: string;
    colour: string;
    label: string;
    format: (value: MapPoint["value"]) => string;
  }) => (
    <div
      data-chart
      data-view={props.view}
      data-colour={props.colour}
      data-label={props.label}
      data-points={props.points
        .map((point) => `${point.label}=${props.format(point.value)}`)
        .join("|")}
    />
  ),
}));

afterEach(close);

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const VISITS = { dataset: "shop", metric: "total_visits" };
const RATING = { dataset: "shop", metric: "rating" };
const INPUTS = {
  points: "venues.venue_id",
  latitude: "venues.latitude",
  longitude: "venues.longitude",
  label: "venues.venue_name",
  category: "venues.venue_type",
  metrics: [VISITS, RATING],
  views: ["points", "clusters"],
  link: "venues/[venue]",
};

const point = (
  key: string,
  value: MapPoint["value"],
  category: string | null = "Bar",
): MapPoint => ({
  key,
  label: `Venue ${key}`,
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
  label: "Total visits",
  format: "#,##0",
  dated: true,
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
      const ref = metric === "rating" ? RATING : VISITS;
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
    seed(INPUTS, { "total_visits:current": answer(points, { missing: 3 }) }),
  );
  expect(chart().getAttribute("data-view")).toBe("points");
  expect(chart().getAttribute("data-colour")).toBe("value");
  expect(chart().getAttribute("data-points")).toContain("Venue 12=1,200");
  expect(document.body.textContent).toContain("12 points in view");
  expect(listed()).toHaveLength(10);
  expect(listed()[0]).toBe("Venue 12Bar1,200");
  expect(listed()[9]).toBe("Venue 3Bar300");
  // Each listed point opens its entity page, as a click on the map does.
  const link = document.querySelector("[data-map-list] a");
  expect(link?.getAttribute("href")).toBe("/pages/venues/12");
  expect(document.querySelector("[data-map-note]")?.textContent).toBe(
    "3 points have no latitude or longitude and are not on the map.",
  );
  expect(document.querySelector("a[download]")?.getAttribute("href")).toBe(
    "/api/v1/query-results/map.csv",
  );
  // The sum of the twelve points, 7,800, is no number a metric promises.
  const text = document.querySelector("[data-block=map]")?.textContent;
  expect(text).not.toContain("7,800");
  expect(text).not.toContain("not built yet");
  // The list reaches every point in view from the keyboard.
  await click("Show every point in view");
  expect(listed()).toHaveLength(12);
});

it("picks a metric, the category and a view with buttons", async () => {
  await show(
    INPUTS,
    seed(INPUTS, {
      "total_visits:current": answer([point("1", 100), point("2", 50, "Cafe")]),
      "rating:current": answer([point("1", 4.5), point("2", 3)], {
        label: "Rating",
        format: "0.0",
      }),
    }),
  );
  expect(
    [...document.querySelectorAll('[aria-label="Show"] button')].map((each) => [
      each.textContent,
      each.getAttribute("aria-pressed"),
    ]),
  ).toEqual([
    ["Total visits", "true"],
    ["Rating", "false"],
    ["Venue type", "false"],
  ]);
  await click("Rating");
  expect(chart().getAttribute("data-points")).toBe("Venue 1=4.5|Venue 2=3.0");
  await click("Venue type");
  expect(chart().getAttribute("data-colour")).toBe("category");
  expect(chart().getAttribute("data-points")).toBe("Venue 1=100|Venue 2=50");
  await click("Clusters");
  expect(chart().getAttribute("data-view")).toBe("clusters");
});

it("splits the map into the period and its comparison when it compares", async () => {
  const inputs = { ...INPUTS, compare: true };
  await show(
    inputs,
    seed(inputs, {
      "total_visits:current": answer([point("1", 100)]),
      "total_visits:comparison": answer([point("1", 80)]),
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
  ).toEqual(["Venue 1=100", "Venue 1=80"]);
});

it("shows a text metric's values as text without sizing its points", async () => {
  const inputs = { ...INPUTS, metrics: [VISITS], category: undefined };
  await show(
    inputs,
    seed(inputs, {
      "total_visits:current": answer(
        [point("1", "2026-11-02"), point("2", null)],
        { label: "Last visit", format: null },
      ),
    }),
  );
  expect(chart().getAttribute("data-points")).toBe(
    "Venue 1=2026-11-02|Venue 2=No value",
  );
  expect(listed()).toEqual(["Venue 1Bar2026-11-02", "Venue 2BarNo value"]);
  expect(document.querySelector('[aria-label="Show"]')).toBeNull();
});

it("says so when no point has a place in the period", async () => {
  await show(
    INPUTS,
    seed(INPUTS, {
      "total_visits:current": answer([], { missing: 1 }),
    }),
  );
  expect(document.body.textContent).toContain("No points in this period.");
  expect(document.querySelector("[data-map-note]")?.textContent).toBe(
    "1 point has no latitude or longitude and is not on the map.",
  );
});

it("reads rows into points, leaving out and counting those without a place", () => {
  const fields = {
    key: "venue_id",
    latitude: "latitude",
    longitude: "longitude",
    label: "venue_name",
    value: "total_visits",
  };
  expect(
    mapPoints(fields, {
      fields: [
        "venue_id",
        "latitude",
        "longitude",
        "venue_name",
        "total_visits",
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
