import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient } from "@tanstack/react-query";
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
import { PageReadContext, pageReadQuery, startSnapshot } from "./page-read";
import { usePageDefinition } from "./blocks/records/data";
import { PAGE } from "./test-open";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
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

it.each([
  ["person", false],
  ["service_account", false],
  ["person", true],
  ["service_account", true],
] as const)(
  "draws alert catalog links in the %s preview without a session (in a page read: %s)",
  async (identity, inRead) => {
    // Inside the render's page read too, the block asks GET /api/v1/alerts
    // itself, so the renderer checks its rules and datasets; the read has none.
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
    const content = (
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
    );
    const read = pageReadQuery(
      "sales/overview",
      {},
      null,
      `preview:${identity}`,
      "renderer",
    );
    // The read's plan has landed, with no alerts line, as a render's read.
    if (inRead) client.setQueryData(read.queryKey, startSnapshot());
    const preview = previewRoot(client, () => (
      <PreviewIdentity.Provider value={identity}>
        {inRead ? (
          <PageReadContext.Provider value={read}>
            {content}
          </PageReadContext.Provider>
        ) : (
          content
        )}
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

it("opens the page's map on the place its export named", async () => {
  const preview = previewRoot(new QueryClient(), () => null, "Porto & Gaia");
  await preview.router.load();
  expect(preview.router.state.location.search).toEqual({
    map_place: "Porto & Gaia",
  });
});

it("numbers a page's section titles once it reads a brand that was not cached", async () => {
  const brand = {
    name: "Acme",
    paths: {},
    ...DEFAULT_NUMBER_BRAND,
    ...DEFAULT_LOOK,
    components: {
      ...DEFAULT_LOOK.components,
      section_titles: {
        ...DEFAULT_LOOK.components.section_titles,
        numbered: true,
      },
    },
  };
  const asked: string[] = [];
  vi.stubGlobal("fetch", (url: string) => {
    asked.push(url);
    return Promise.resolve(Response.json(brand));
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const preview = previewRoot(client, () => (
    <PageContent
      page={{ ...PAGE, sections: [{ title: "First", blocks: [] }] }}
      blocks={{}}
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
  await vi.waitFor(() => {
    expect(
      document
        .querySelector("h2.mb-section-title")
        ?.getAttribute("data-numbered"),
    ).toBe("true");
  });
  expect(asked).toEqual(["/brand/brand.json"]);
});
