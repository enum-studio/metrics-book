import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { meQuery } from "../shell/theme";
import Alerts from "./blocks/alerts";
import { alertsQuery } from "./blocks/alerts/data";
import { pageFilters } from "./filters";
import { PreviewIdentity } from "./preview-context";
import { previewRoot } from "./preview-root";
import { PageContent } from "./content";
import { usePageDefinition } from "./blocks/records/data";
import type { BlockProps } from "./blocks/types";
import { PAGE } from "./test-open";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
});

it("finishes the visible anonymous KPI before starting a deferred block", async () => {
  const observed = new Map<Element, () => void>();
  class ViewportObserver {
    constructor(
      private readonly callback: (
        entries: { isIntersecting: boolean }[],
      ) => void,
    ) {}
    observe(element: Element) {
      observed.set(element, () => {
        this.callback([{ isIntersecting: true }]);
      });
    }
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", ViewportObserver);
  const client = new QueryClient();
  const gate = Promise.withResolvers<number>();
  const requests: string[] = [];
  client.setQueryData(meQuery.queryKey, {
    kind: "anonymous",
    id: "anonymous",
    name: "Public demo",
    email: "",
    may_admin: false,
    theme: "system",
  });
  function Tile({ inputs }: BlockProps) {
    const id = String(inputs.id);
    const value = useQuery({
      queryKey: ["pages", "tile", id],
      queryFn: () => {
        requests.push(id);
        return id === "visible" ? gate.promise : Promise.resolve(22);
      },
    });
    return <p data-cell={id}>{value.data}</p>;
  }
  const preview = previewRoot(client, () => (
    <PageContent
      page={{
        ...PAGE,
        sections: [
          {
            blocks: [
              { kpi_tiles: { id: "visible" } },
              { kpi_tiles: { id: "below" } },
            ],
          },
        ],
      }}
      blocks={{ kpi_tiles: Tile }}
      filters={pageFilters(
        [],
        {},
        { today: "2026-11-24", weekStarts: "monday" },
      )}
      theme="light"
      prioritizeViewport
    />
  ));
  try {
    await act(async () => {
      root = createRoot(
        document.body.appendChild(document.createElement("div")),
      );
      root.render(preview.element);
      await preview.router.load();
    });
    expect(requests).toEqual([]);
    const activate = [...observed.values()][0];
    if (!activate) throw new Error("The visible tile was not observed");
    act(activate);
    await vi.waitFor(() => {
      expect(requests).toEqual(["visible"]);
    });
    expect(document.querySelector("[data-cell=below]")).toBeNull();
    await act(async () => {
      gate.resolve(71);
      await gate.promise;
    });
    await vi.waitFor(() => {
      expect(requests).toEqual(["visible", "below"]);
      expect(document.querySelector("[data-cell=visible]")?.textContent).toBe(
        "71",
      );
      expect(document.querySelector("[data-cell=below]")?.textContent).toBe(
        "22",
      );
    });
  } finally {
    act(() => root?.unmount());
    root = undefined;
    client.clear();
    vi.unstubAllGlobals();
  }
});

it("provides the resolved page definition to blocks outside a page route", async () => {
  const client = new QueryClient();
  const page = {
    ...PAGE,
    title: "Preview definition",
    sections: [{ blocks: [{ probe: {} }] }],
  };
  function Probe() {
    const definition = usePageDefinition();
    return <p data-definition>{definition?.title}</p>;
  }
  const preview = previewRoot(client, () => (
    <PageContent
      page={page}
      blocks={{ probe: Probe }}
      filters={pageFilters(
        [],
        {},
        { today: "2026-11-24", weekStarts: "monday" },
      )}
      theme="light"
    />
  ));
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(preview.element);
    await preview.router.load();
  });
  expect(document.querySelector("[data-definition]")?.textContent).toBe(
    "Preview definition",
  );
  expect(
    client
      .getQueryCache()
      .getAll()
      .every((query) => query.state.fetchStatus === "idle"),
  ).toBe(true);
});

it.each(["person", "service_account"] as const)(
  "draws alert catalog links in the %s preview without a session",
  async (identity) => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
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
    client.setQueryData(
      alertsQuery(["sales_down"], `preview:${identity}`).queryKey,
      {
        alerts: [
          {
            rule: "sales_down",
            severity: "warning",
            metric: { metric: "net_sales", dataset: "shop" },
            format: null,
            when: { change: "-10%", against: "prior_period" },
            period: { start: "2026-11-16", end: "2026-11-23" },
            groups: [
              {
                by: {},
                value: "900",
                compared: "1000",
                change: -0.1,
                triggered: true,
              },
            ],
          },
        ],
      },
    );
    const errors: unknown[] = [];
    const preview = previewRoot(client, () => (
      <PreviewIdentity.Provider value={identity}>
        <PageContent
          page={{
            ...PAGE,
            sections: [{ blocks: [{ alerts: { rules: ["sales_down"] } }] }],
          }}
          blocks={{ alerts: Alerts }}
          filters={pageFilters(
            [],
            {},
            { today: "2026-11-24", weekStarts: "monday", shown: [] },
          )}
          theme="light"
        />
      </PreviewIdentity.Provider>
    ));
    await act(async () => {
      root = createRoot(
        document.body.appendChild(document.createElement("div")),
        {
          onUncaughtError: (error) => {
            errors.push(error);
          },
        },
      );
      root.render(preview.element);
      await preview.router.load();
    });
    expect(errors).toEqual([]);
    expect(client.getQueryState(meQuery.queryKey)?.fetchStatus).toBe("idle");
    expect(
      document
        .querySelector("[data-alert-rule=sales_down] a")
        ?.getAttribute("href"),
    ).toBe("/catalog/metrics/shop/net_sales");
  },
);
