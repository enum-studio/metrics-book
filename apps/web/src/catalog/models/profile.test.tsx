import type * as apiClient from "../../api/client";
import { ApiError } from "../../api/client";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { close, openAt } from "../../pages/test-open";
import { meQuery } from "../../shell/theme";
import { lineageQuery, rootOnly } from "../lineage/queries";

vi.mock("../../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});

afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

const name = "int_orders";
const id = "dbt_model:" + name;
const measured = "2026-11-24T10:15:30Z";
const root = {
  kind: "node" as const,
  node_kind: "dbt_model" as const,
  id,
  name,
  label: null,
  layer: "intermediate",
  depth: 0,
  from_template: false,
  table: null,
  columns: [
    {
      kind: "dbt_column" as const,
      id: "dbt_column:int_orders.order_key",
      name: "order_key",
      data_type: "varchar",
    },
  ],
};

const published = {
  can_request: true,
  pending: false,
  status: "passed",
  profile: {
    measured_at: measured,
    row_count: 50,
    sampled: true,
    sample_limit: 50,
    columns: [
      {
        name: "order_key",
        null_count: 1,
        non_null_count: 49,
        distinct_count: 42,
      },
    ],
  },
};

async function openColumns(demo = false) {
  await openAt("/catalog/lineage/" + id + "?view=preview", (client) => {
    client.setQueryData(
      lineageQuery(
        id,
        rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
      ).queryKey,
      { root, nodes: [root], edges: [], truncated: false },
    );
    client.setQueryData(["catalog", "model-profile", name], {
      ...published,
      can_request: !demo,
    });
    if (demo)
      client.setQueryData(meQuery.queryKey, {
        kind: "anonymous",
        id: "anonymous",
        name: "Public demo",
        may_admin: false,
        access_version: "v1",
        email: "demo@example.test",
        theme: "light",
      });
  });
}

function profilerButton() {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>("main button"),
  ).find((button) => button.textContent.trim() === "Run profiler");
}

it("requests profiling once and keeps the previous profile visible while the job is pending", async () => {
  const endpoint = "/api/v1/catalog/models/" + name + "/profile";
  const accepted = Promise.withResolvers<Response>();
  const request = vi.fn(() => accepted.promise);
  vi.stubGlobal("fetch", (input: Request) => {
    if (new URL(input.url).pathname !== endpoint)
      return Promise.resolve(Response.json(null));
    if (input.method === "POST") return request();
    return Promise.resolve(
      Response.json({
        ...published,
        pending: request.mock.calls.length === 1,
        status: request.mock.calls.length === 1 ? "pending" : "passed",
      }),
    );
  });
  await openColumns();

  const button = profilerButton();
  expect(button?.disabled).toBe(false);
  await act(async () => {
    button?.click();
    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledTimes(1);
    });
  });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(button?.disabled).toBe(true);
  });
  act(() => {
    button?.click();
    accepted.resolve(Response.json({ pending: true }, { status: 202 }));
  });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(
      document.querySelector('[aria-label="Model columns"] [role=status]')
        ?.textContent,
    ).toBe("Profiling in progress…");
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(
    document.querySelector<HTMLTimeElement>('[aria-label="Model columns"] time')
      ?.dateTime,
  ).toBe(measured);
});

it("shows why Run profiler is disabled in the read-only demo", async () => {
  await openColumns(true);
  const button = profilerButton();
  expect(button?.disabled).toBe(true);
  const description = button?.getAttribute("aria-describedby");
  expect(description && document.getElementById(description)?.textContent).toBe(
    "The demo is read-only.",
  );
  expect(
    document.querySelector<HTMLTimeElement>('[aria-label="Model columns"] time')
      ?.dateTime,
  ).toBe(measured);
});

it("lays the profiled columns out as one card per row, each cell labelled by its column", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json(null)));
  await openColumns();
  // A DataTable, which the stylesheet shows as cards below 56rem, not a
  // table inside a horizontal scroll region.
  const table = document.querySelector(
    'main [aria-label="Model columns"] .data-table table[aria-label="Column details"]',
  );
  expect(table).not.toBeNull();
  expect(table?.className).not.toContain("min-w-");
  expect(
    document.querySelector(
      'main [aria-label="Model columns"] .overflow-x-auto',
    ),
  ).toBeNull();
  const row = table?.querySelector("tr.data-row");
  expect(row?.querySelector("th[scope=row]")?.textContent).toContain(
    "order_key",
  );
  expect(
    Array.from(row?.querySelectorAll("td") ?? [], (cell) =>
      cell.getAttribute("data-label"),
    ),
  ).toEqual(["Type", "Description", "Distinct", "Distribution"]);
});

it("marks a column the profile shows at counts only with its policy tag chip", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json(null)));
  await openAt("/catalog/lineage/" + id + "?view=preview", (client) => {
    client.setQueryData(
      lineageQuery(
        id,
        rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
      ).queryKey,
      { root, nodes: [root], edges: [], truncated: false },
    );
    client.setQueryData(["catalog", "model-profile", name], {
      ...published,
      masked_fields: [{ field: "order_key", tag: "pii", mask: "sha256" }],
    });
  });
  const row = document.querySelector(
    'main table[aria-label="Column details"] tr.data-row',
  );
  const chips = row?.querySelector('[role="group"][aria-label="Policy tags"]');
  expect(chips?.textContent).toContain("pii");
  expect(chips?.textContent).toContain("hashed for you");
});

it("says why a view can lack a preview and a profile", async () => {
  for (const materialization of ["view", "table"]) {
    const model = { ...root, materialization };
    await openAt("/catalog/lineage/" + id + "?view=preview", (client) => {
      client.setQueryData(
        lineageQuery(
          id,
          rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
        ).queryKey,
        { root: model, nodes: [model], edges: [], truncated: false },
      );
      client.setQueryData(["catalog", "model-profile", name], {
        can_request: true,
        pending: false,
        status: "never",
      });
      client
        .query({
          queryKey: ["catalog", "model-preview", name],
          queryFn: () => Promise.reject(new ApiError(404, "not_found", "None")),
          retry: false,
        })
        .catch(() => undefined);
    });
    const text = document.body.textContent;
    expect(text).toContain("Preview unavailable");
    expect(text.split("This model is a view.")).toHaveLength(
      materialization === "view" ? 3 : 1,
    );
    close();
  }
});
