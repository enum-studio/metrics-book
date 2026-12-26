// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { FreshnessCardFacts } from "../data-freshness";
import { expect, it } from "vitest";
import { ApiError } from "../../api/client";
import { createApi } from "../../api/client";
import { QueryClient } from "@tanstack/react-query";
import { lineageQuery } from "./queries";
import type { LineageState } from "../../url-state";
import { NodeFacts } from "./card";
import { ComparisonNotice, LineageControls, LineageResult } from "./explorer";

it("fetches once for each view", async () => {
  const node = "dbt_model:orders";
  const calls: URL[] = [];
  const api = createApi({
    baseUrl: "https://lineage.example",
    fetch: (request) => {
      calls.push(new URL(request.url));
      return Promise.resolve(
        Response.json({ root: null, nodes: [], edges: [], truncated: false }),
      );
    },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  try {
    const states: LineageState[] = [
      { up: 1, down: 0, level: "models", metrics: false },
      { up: 0, down: 2, level: "models", metrics: true },
      { up: 1, down: 1, level: "columns", metrics: false },
      { up: 0, down: 0, level: "models", metrics: true, compare: node },
    ];
    for (const [index, state] of states.entries()) {
      await client.query(lineageQuery(node, state, api));
      expect(calls).toHaveLength(index + 1);
      expect(calls[index]?.pathname).toBe(
        `/api/v1/lineage/${encodeURIComponent(node)}`,
      );
      expect(calls[index]?.searchParams.get("up_depth")).toBe(String(state.up));
      expect(calls[index]?.searchParams.get("down_depth")).toBe(
        String(state.down),
      );
    }
    expect(calls[0]?.searchParams.get("direction")).toBe("up");
    expect(calls[1]?.searchParams.get("direction")).toBe("down");
  } finally {
    client.clear();
  }
}, 60_000);

it("warns about the 10-hop bound even for an empty comparison", () => {
  const html = renderToStaticMarkup(
    <>
      <ComparisonNotice
        compare="beyond_limit"
        graph={{ nodes: [], edges: [], truncated: false, depth_limited: true }}
      />
      <LineageResult
        pending={false}
        error={null}
        graph={{ nodes: [], edges: [], truncated: false }}
      />
    </>,
  );
  expect(html).toContain("stops after 10 steps");
  expect(html).toContain("longer path");
  expect(html).toContain("No lineage to show");
  expect(
    renderToStaticMarkup(
      <ComparisonNotice
        graph={{ nodes: [], edges: [], truncated: false, depth_limited: true }}
      />,
    ),
  ).toBe("");
});

it("keeps the angle brackets of a description as text", () => {
  const html = renderToStaticMarkup(
    <NodeFacts
      node={{
        kind: "node",
        node_kind: "dbt_column",
        id: "dbt_column:dim_customers.customer_email",
        name: "customer_email",
        label: null,
        layer: "marts",
        depth: 0,
        from_template: false,
        table: null,
        description: "Such as customer_<n>@example.com <b>here</b>.",
      }}
    />,
  );
  expect(html).toContain("customer_&lt;n&gt;@example.com");
  expect(html).not.toContain("<b>");
});

it("shows a plain description without Markdown punctuation or link targets", () => {
  const html = renderToStaticMarkup(
    <NodeFacts
      node={{
        kind: "node",
        node_kind: "dbt_model",
        id: "orders",
        name: "orders",
        label: null,
        layer: "mart",
        depth: 0,
        from_template: false,
        table: null,
        description: "### Description\n\n**Orders** from [sources](/private).",
      }}
    />,
  );
  expect(html).toContain("Orders");
  expect(html).toContain("sources");
  expect(html).not.toMatch(/###|\*\*|\/private|<h3|<a/);
});

it("renders the stored dbt materialization and description", () => {
  const html = renderToStaticMarkup(
    <NodeFacts
      node={{
        kind: "node",
        node_kind: "dbt_model",
        id: "dbt_model:orders",
        name: "orders",
        label: null,
        layer: "staging",
        depth: 0,
        from_template: false,
        table: null,
        materialization: "view",
        description: "Orders prepared for reporting.",
      }}
    />,
  );
  expect(html).toContain("dbt · view");
  expect(html).toContain("Orders prepared for reporting.");
});

it("shows loading before the lineage answer arrives", () => {
  expect(
    renderToStaticMarkup(<LineageResult pending error={null} />),
  ).toContain("Loading lineage");
});
it("shows an empty graph without claiming a missing node exists", () => {
  expect(
    renderToStaticMarkup(
      <LineageResult
        pending={false}
        error={null}
        graph={{ nodes: [], edges: [], truncated: false }}
      />,
    ),
  ).toContain("No lineage to show");
});
it("shows API faults and refusals with their actual sentence", () => {
  for (const status of [403, 404, 503])
    expect(
      renderToStaticMarkup(
        <LineageResult
          pending={false}
          error={
            new ApiError(status, "unavailable", `Refused ${String(status)}`)
          }
        />,
      ),
    ).toContain(`Refused ${String(status)}`);
});
it("collapses embedded controls and exposes bounded depths and both views", () => {
  const html = renderToStaticMarkup(
    <LineageControls
      compact
      state={{ up: 2, down: 1, metrics: false, level: "models" }}
      change={() => {
        throw new Error("rendering must not navigate");
      }}
    />,
  );
  expect(html).toContain("<details");
  expect(html).not.toContain("open=");
  expect(html).toContain("Upstream");
  expect(html).toContain('value="5"');
  expect(html).not.toContain('value="6"');
  expect(html).toContain("Columns");
  expect(html).toContain("Show metrics");
  expect(
    renderToStaticMarkup(
      <LineageControls
        state={{ up: 1, down: 1, metrics: false, level: "models" }}
        change={() => {
          throw new Error("rendering must not navigate");
        }}
      />,
    ),
  ).not.toContain("<details");
});

it("labels known input loads without making up a source update", () => {
  const html = renderToStaticMarkup(
    <NodeFacts
      node={{
        kind: "node",
        node_kind: "dbt_model",
        id: "dbt_model:orders",
        name: "orders",
        label: null,
        layer: "mart",
        depth: 0,
        from_template: false,
        table: null,
        description: null,
        data_freshness: {
          transformed_at: "2026-11-27T09:00:00Z",
          complete: false,
          inputs: [
            {
              node_id: "raw_table:shop.orders",
              label: "Orders input",
              loaded_at: "2026-11-26T08:00:00Z",
              source_updated_at: null,
            },
          ],
        },
      }}
    />,
  );
  expect(html).toContain("dbt rebuilt");
  expect(html).toContain("Known input load");
  expect(html).not.toContain("source update");
});

it("names the oldest live load when it leaves a frozen copy out", () => {
  const input = { label: "A", source_updated_at: null };
  const html = renderToStaticMarkup(
    <FreshnessCardFacts
      freshness={{
        transformed_at: null,
        complete: true,
        inputs: [
          {
            ...input,
            node_id: "raw_table:shop.a",
            loaded_at: "2026-11-26T08:00:00Z",
          },
          {
            ...input,
            node_id: "raw_table:old.a",
            loaded_at: "2025-11-24T06:00:00Z",
            frozen: true,
          },
        ],
      }}
    />,
  );
  expect(html).toContain("Oldest live input load");
  expect(html).toContain("26 Nov");
});

it("names a check beside a load when a source had no new rows", () => {
  const html = renderToStaticMarkup(
    <FreshnessCardFacts
      freshness={{
        transformed_at: null,
        complete: true,
        inputs: [
          {
            node_id: "raw_table:shop.holidays",
            label: "Holidays",
            loaded_at: null,
            checked_at: "2026-11-26T08:00:00Z",
            source_updated_at: null,
          },
        ],
      }}
    />,
  );
  expect(html).toContain("Oldest input load or check");
  expect(html).toContain("26 Nov");
});

it("shows the oldest load, not a source update, when only one input reports one", () => {
  const html = renderToStaticMarkup(
    <FreshnessCardFacts
      freshness={{
        transformed_at: null,
        complete: true,
        inputs: [
          {
            node_id: "raw_table:shop.a",
            label: "A",
            loaded_at: "2026-11-26T08:00:00Z",
            source_updated_at: "2026-11-25T07:00:00Z",
          },
          {
            node_id: "raw_table:shop.b",
            label: "B",
            loaded_at: "2026-11-24T06:00:00Z",
            source_updated_at: null,
          },
        ],
      }}
    />,
  );
  expect(html).toContain("Oldest input load");
  expect(html).toContain("24 Nov");
  expect(html).not.toContain("source update");
  expect(html).not.toContain("25 Nov");
});
