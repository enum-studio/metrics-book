// @vitest-environment-options {"url":"http://127.0.0.1:9/"}
// Nothing answers on port 9, so a query a test forgot to seed fails on every
// machine, not only where no local server happens to listen.
import { DEFAULT_NUMBER_BRAND, valueName } from "@metrics-book/charts";
import { brandQuery, parseBrand } from "../../shell/brand";
import { meQuery } from "../../shell/theme";
import { DEFAULT_LOOK } from "../../shell/brand-look.fixture";
import { renderToStaticMarkup } from "react-dom/server";
import {
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { ApiError } from "../../api/client";
import { valuesSearch } from "../../url-state";
import { metricQuery } from "../metric/queries";
import {
  valuesQuery,
  queryCommand,
  resolveView,
  type Metric,
  type Values,
} from "./queries";
import { Headline } from "./headline";
import MetricValues, { ValuesFailure } from "./page";
import { Breakdown } from "./breakdown";
import { MetricFailure } from "./page";

it("shows the delivered brand's currency in the headline", () => {
  const brand = parseBrand({
    name: "Metrics",
    paths: {},
    locale: "da-DK",
    currency: "DKK",
    ...DEFAULT_LOOK,
  });
  const html = renderToStaticMarkup(
    <Headline
      brand={brand}
      format="[$]#,##0.00"
      compare="none"
      headline={{
        value: "12345.67",
        comparison: null,
        change: null,
        verdict: null,
      }}
    />,
  );
  expect(html).toContain("12.345,67\u00a0kr.");
  const headline = {
    value: "12345.67",
    comparison: null,
    change: null,
    verdict: null,
  };
  const table = renderToStaticMarkup(
    <Breakdown
      brand={brand}
      headline={headline}
      format="[$]#,##0.00"
      compare="none"
      share
      member={undefined}
      select={() => {}}
      memberName={(member) => valueName(member, "orders.channel")}
      breakdown={{
        field: "channel",
        members: ["direct"],
        rows: [{ member: "direct", ...headline, share: 1 }],
      }}
    />,
  );
  expect(table).toContain("12.345,67\u00a0kr.");
  expect(table).toContain("100,0\u00a0%");
});

const block = {
  matures_after_days: 0,
  date: "dates.calendar_date",
  periods: ["7d", "12m"],
  period: "12m",
  grain: "auto" as const,
  compare: "last_year" as const,
  breakdowns: { channel: "sessions.channel" },
  breakdown: "channel",
};
it("copies a runnable mb query with shell-quoted AQL", () => {
  expect(queryCommand("sales", "filters { channel = 'email' }")).toBe(
    "mb query --dataset sales --aql 'filters { channel = '\\''email'\\'' }'",
  );
});
it("preserves a previous-period comparison after turning it on again", () => {
  expect(
    resolveView({ ...block, compare: "previous_period" }, { compare: true })
      .compare,
  ).toBe("previous_period");
});
it("keeps null-format ratios readable and omits comparison text when off", () => {
  const html = renderToStaticMarkup(
    <Headline
      brand={DEFAULT_NUMBER_BRAND}
      headline={{
        value: "0.37",
        comparison: null,
        change: null,
        verdict: null,
      }}
      format={null}
      compare="none"
    />,
  );
  expect(html).toContain("0.37");
  expect(html).not.toContain("comparison");
});
it("shows no comparison and no verdict when last year's history is incomplete", () => {
  const html = renderToStaticMarkup(
    <Headline
      brand={DEFAULT_NUMBER_BRAND}
      headline={{
        value: "0.394",
        comparison: null,
        change: null,
        verdict: null,
      }}
      format="0.0%"
    />,
  );
  expect(html).toContain("39.4%");
  expect(html).toContain("No comparison value");
  expect(html).not.toMatch(/[↑↓]|better|worse|flat/u);
});
it("names the available comparison when there is no current value", () => {
  const html = renderToStaticMarkup(
    <Headline
      brand={DEFAULT_NUMBER_BRAND}
      headline={{
        value: null,
        comparison: "9150.45",
        change: null,
        verdict: null,
      }}
      format="#,##0.00"
      compare="last_year"
    />,
  );
  expect(html).toContain("Last year: 9,150.45");
  expect(html).not.toContain("No comparison");
});
it("uses one not-found heading for a missing metric and an error for a 503", () => {
  const missing = renderToStaticMarkup(
    <MetricFailure error={new ApiError(404, "not_found", "Missing metric.")} />,
  );
  expect(missing.match(/Metric not found/g)).toHaveLength(1);
  expect(missing).toContain('href="/catalog"');
  const failed = renderToStaticMarkup(
    <MetricFailure error={new ApiError(503, "unavailable", "Try later.")} />,
  );
  expect(failed).toContain("Something went wrong");
  expect(failed).not.toContain("Metric not found");
});
it("uses the stable colour list in the table and hides disabled comparisons and empty shares", () => {
  const row = {
    member: "direct",
    value: "1",
    comparison: null,
    share: 1,
    change: null,
  };
  const html = renderToStaticMarkup(
    <Breakdown
      brand={DEFAULT_NUMBER_BRAND}
      breakdown={{
        field: "channel",
        members: ["affiliate", "direct", "email"],
        rows: [row],
      }}
      headline={{ value: "1", comparison: null, change: null, verdict: null }}
      compare="none"
      format={null}
      share
      member={undefined}
      select={() => {}}
      memberName={(member) => valueName(member, "orders.channel")}
    />,
  );
  expect(html).toContain("member-2");
  expect(html).not.toContain("Last year");
  expect(html).not.toContain("No comparison");
  const empty = renderToStaticMarkup(
    <Breakdown
      brand={DEFAULT_NUMBER_BRAND}
      breakdown={{ field: "channel", members: [], rows: [] }}
      headline={{ value: null, comparison: null, change: null, verdict: null }}
      compare="none"
      format={null}
      share
      member={undefined}
      select={() => {}}
      memberName={(member) => valueName(member, "orders.channel")}
    />,
  );
  expect(empty).not.toContain("100.0%");
});
it("validates URL choices against the resolved block before requesting AQL", () => {
  expect(
    resolveView(block, { period: "evil", grain: "evil", breakdown: "evil" }),
  ).toEqual({
    period: "12m",
    grain: "auto",
    breakdown: "channel",
    compare: "last_year",
  });
  expect(
    resolveView(block, {
      period: "7d",
      grain: "day",
      breakdown: "none",
      compare: false,
    }),
  ).toEqual({
    period: "7d",
    grain: "day",
    breakdown: "none",
    compare: "none",
  });
  expect(
    resolveView({ ...block, compare: "previous_period" }, {}).compare,
  ).toBe("previous_period");
});
it("keeps member-line mode in URL state and discards untrusted booleans", () => {
  expect(
    valuesSearch({ __TSearchSchemaInput__: "TSearchSchemaInput", lines: true })
      .lines,
  ).toBe(true);
  expect(
    valuesSearch({
      __TSearchSchemaInput__: "TSearchSchemaInput",
      lines: "true",
    }).lines,
  ).toBeUndefined();
});
it.each([
  ["better", 0.1, "↑ +10.0% better"],
  ["worse", -0.1, "↓ -10.0% worse"],
  ["flat", 0.004, "0.4% flat"],
] as const)(
  "names a %s change with its sign and verdict",
  (verdict, change, text) => {
    const html = renderToStaticMarkup(
      <Headline
        brand={DEFAULT_NUMBER_BRAND}
        headline={{ value: "1000", comparison: "900", change, verdict }}
        format="#,##0"
      />,
    );
    expect(html).toContain(text);
    expect(html).toContain("1,000");
    expect(html.includes("text-worse")).toBe(verdict === "worse");
    if (verdict === "flat") expect(html).not.toMatch(/[↑↓]/);
  },
);
it.each(["values_unavailable", "not_found", "forbidden", "unavailable"])(
  "renders the %s state",
  (kind) => {
    const html = renderToStaticMarkup(
      <ValuesFailure
        error={
          new ApiError(
            kind === "not_found" ? 404 : kind === "forbidden" ? 403 : 409,
            kind,
            "The API sentence.",
          )
        }
        dataset="sales"
      />,
    );
    expect(html).toContain("The API sentence.");
    if (kind === "values_unavailable") {
      expect(html).toContain("data-empty-state");
      expect(html).toContain("datasets.sales.date");
      expect(html).toContain("semantic/metric_values.yml");
      expect(html).not.toContain('role="alert"');
    } else if (kind === "not_found" || kind === "forbidden") {
      expect(html).toContain("Metric not found");
      expect(html).not.toContain('role="alert"');
    } else expect(html).toContain('role="alert"');
  },
);
it("shows loading and an empty range without drawing a chart", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
    },
  });
  // The ownership line asks for the account even when queries default off.
  client.setQueryData(meQuery.queryKey, {
    kind: "anonymous",
    id: "anonymous",
    name: "",
    email: "",
    may_admin: false,
    access_version: "v1",
    theme: "system",
  });
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Metrics",
      paths: {},
      locale: "en-GB",
      currency: "EUR",
      ...DEFAULT_LOOK,
    }),
  );
  const rootRoute = createRootRoute();
  const shell = createRoute({ getParentRoute: () => rootRoute, id: "shell" });
  const tree = createRoute({ getParentRoute: () => shell, id: "tree" });
  const page = createRoute({
    getParentRoute: () => tree,
    path: "catalog/metrics/$dataset/$metric/values",
    validateSearch: valuesSearch,
    component: MetricValues,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      shell.addChildren([tree.addChildren([page])]),
    ]),
    history: createMemoryHistory({
      initialEntries: ["/catalog/metrics/sales/net/values"],
    }),
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      await router.load();
    });
    expect(container.textContent).toContain("Loading the metric");
    const metric: Metric = {
      name: "net",
      label: "Net sales",
      dataset: "sales",
      tags: ["rollup:ratio"],
      from_template: false,
      format: "0.0",
      values: block,
    };
    const empty: Values = {
      metric: "sales.net",
      through: "2026-10-24",
      period: "12m",
      from: "2025-11-01",
      to: "2026-10-24",
      grain: "month",
      compare: "last_year",
      headline: { value: null, comparison: null, change: null, verdict: null },
      series: [{ name: "current", points: [] }],
      breakdown: null,
      aql: "explore {}",
      aql_exact: true,
      csv_url: "/csv",
    };
    await act(async () => {
      client.setQueryData(
        valuesQuery("sales.net", resolveView(block, {})).queryKey,
        empty,
      );
      client.setQueryData(
        metricQuery("sales", "net").queryKey,
        metric as never,
      );
      await new Promise<void>((done) => {
        notifyManager.schedule(done);
      });
    });
    expect(container.textContent).toContain("No values in this date range");
    expect(container.querySelector("[data-values-chart]")).toBeNull();
    expect(container.textContent).toContain("Show the query");
    await act(async () => {
      const key = valuesQuery("sales.net", resolveView(block, {})).queryKey;
      client.setQueryData(key, {
        ...empty,
        aql: "explore { measures { net } }",
      });
      await client
        .query({
          queryKey: key,
          staleTime: 0,
          queryFn: () =>
            Promise.reject(
              new ApiError(
                429,
                "rate_limited",
                "Rate limited. Retry after 26 s.",
                undefined,
                26,
              ),
            ),
        })
        .catch((error: unknown) => {
          if (!(error instanceof ApiError) || error.status !== 429) throw error;
        });
      await new Promise<void>((done) => {
        notifyManager.schedule(done);
      });
    });
    expect(container.textContent).toContain(
      "Too many requests. You are seeing the last result. Try again in 26 s.",
    );
    expect(container.textContent).toContain("explore { measures { net } }");
    expect(container.textContent).toContain("Show the query");
    expect(container.textContent).not.toContain("Something went wrong");
    // A picked member the query cannot hold safely: no command to paste.
    await act(async () => {
      client.setQueryData(
        valuesQuery("sales.net", resolveView(block, {})).queryKey,
        { ...empty, aql_exact: false },
      );
      await new Promise<void>((done) => {
        notifyManager.schedule(done);
      });
    });
    expect(container.textContent).toContain("No values in this date range");
    expect(container.textContent).not.toContain("Show the query");
    expect(container.textContent).not.toContain("mb query");
  } finally {
    act(() => {
      root.unmount();
    });
    container.remove();
    client.clear();
  }
});
