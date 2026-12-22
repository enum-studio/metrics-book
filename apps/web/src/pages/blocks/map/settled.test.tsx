import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "../../data";
import { pageFilters } from "../../filters";
import { pageSettled } from "../../settled";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { mapQuery } from "./data";

// The map's code arrives only when the test lets it, as in a slow renderer:
// until then the chart suspends, and the block shows its loading state.
type Gate = { open?: () => void };
const chunk = vi.hoisted((): { loaded: Promise<void>; gate: Gate } => {
  const gate: Gate = {};
  const loaded = new Promise<void>((resolve) => {
    gate.open = resolve;
  });
  return { loaded, gate };
});
vi.mock("../../../charts/map", async () => {
  const { use } = await import("react");
  return {
    default: function Chart() {
      use(chunk.loaded);
      return <div data-chart />;
    },
  };
});

vi.setConfig({ testTimeout: 60000 });

afterEach(close);

const VISITS = { dataset: "shop", metric: "number_of_store_visits" };
const INPUTS = {
  points: "stores.location_id",
  latitude: "stores.latitude",
  longitude: "stores.longitude",
  label: "stores.store_name",
  metrics: [VISITS],
};

const settle = async () => {
  for (let round = 0; round < 3; round++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};

it("keeps a page unsettled while its map's chunk loads, so an export never prints the loading state", async () => {
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  await openAt("/pages/sales/overview", (seeded) => {
    seeded.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ map: INPUTS }] }] as Page["sections"],
    });
    seeded.setQueryData(
      mapQuery(VISITS, INPUTS, filters, null, "current").queryKey,
      {
        points: [
          {
            key: "1",
            label: "Store 1",
            latitude: 55.6,
            longitude: 12.5,
            category: null,
            value: 100,
          },
        ],
        missing: 0,
        capped: false,
        label: "Number of store visits",
        format: "#,##0",
        direction: null,
        dated: true,
        amount: true,
        csv: "/api/v1/query-results/map.csv",
        data: { columns: [], rows: [] },
      },
    );
  });
  await settle();
  // The export's own read has answered, so only the drawing is left: the page
  // waits while the map's code is still on its way.
  const read = new QueryClient();
  read.setQueryData(["pages", "page", PAGE.path], PAGE);
  expect(document.body.textContent).toContain("Loading the map");
  expect(pageSettled(read)).toBe("pending");
  // The renderer finds the loading state by its one attribute and names the
  // block by its wrapper (report_previews.loading_blocks).
  const loading = () =>
    [...document.querySelectorAll("[data-loading]")].map((node) => {
      const block = node.closest("[data-block]");
      return `${block?.getAttribute("data-block-id") ?? ""} ${block?.getAttribute("data-block") ?? ""}`;
    });
  expect(loading()).toContain("0.0 map");
  chunk.gate.open?.();
  // React shows a suspended part's content no sooner than 300 ms in.
  await vi.waitFor(async () => {
    await settle();
    expect(document.querySelector("[data-chart]")).not.toBeNull();
  });
  expect(document.body.textContent).not.toContain("Loading the map");
  expect(pageSettled(read)).toBe("passed");
  expect(loading()).not.toContain("0.0 map");
});
