import type * as apiClient from "../api/client";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { afterEach, expect, it, vi } from "vitest";
import { mountReport } from "./host";

const transport = vi.hoisted(() =>
  vi.fn<(request: Request) => Promise<Response>>(),
);

vi.mock("../api/client", async (importOriginal) => {
  const original = await importOriginal<typeof apiClient>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: transport,
    }),
  };
});
afterEach(() => {
  transport.mockReset();
  vi.restoreAllMocks();
});

it.each(["core.submitQuery", "core.fieldSuggestions", "export.query"])(
  "keeps the page dimension, entity and period bounds on %s",
  async (name) => {
    const requests: unknown[] = [];
    transport.mockImplementation(async (request: Request) => {
      if (request.method === "GET")
        return new Response("value\n1\n", {
          headers: { "x-answered-for": "person:viewer:1" },
        });
      requests.push(await request.json());
      return Response.json({
        columns: [],
        result: { records: [], fields: [] },
        result_id: "stored",
        next_cursor: null,
        total_rows: 0,
      });
    });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:result");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const filters = [
      { field: "orders.country", operator: "is", values: ["DK"] },
      { field: "orders.id", operator: "is", values: ["order-42"] },
    ];
    const conditions = [
      {
        expr: "(orders.date >= @2026-11-01 and orders.date <= @2026-11-25) or (orders.date >= @2025-11-01 and orders.date <= @2025-11-25)",
      },
    ];
    const mount = mountReport(
      document.body,
      "",
      {},
      "light",
      "Drawing",
      false,
      DEFAULT_NUMBER_BRAND,
      {
        plugins: [],
        queryInput: (dataset) => {
          expect(dataset).toBe("sales");
          return { filters, conditions, sorts: [], dateDrills: [] };
        },
      },
    );
    try {
      const ownFilter = {
        field: "orders.country",
        operator: "is",
        values: ["US"],
      };
      // A cross-filter: the api takes a number inside a group as text too.
      const picked = (quantity: unknown) => ({
        or: [
          {
            filters: [
              { field: "orders.quantity", operator: "is", values: [quantity] },
              ownFilter,
            ],
          },
          {
            filters: [
              { field: "orders.country", operator: "is_null", values: [] },
            ],
          },
        ],
      });
      await mount.call(
        name,
        name === "core.fieldSuggestions"
          ? { dataset: "sales", model: "orders", field: "country", q: "D" }
          : {
              dataset: "sales",
              aql: "explore { measures { count() } }",
              input: {
                filters: [ownFilter, picked(17)],
                conditions: [{ expr: "true" }],
                sorts: [],
                dateDrills: [],
              },
              format: "csv",
            },
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        dataset: "sales",
        input: {
          filters: [
            ...(name === "core.fieldSuggestions"
              ? [
                  {
                    field: "orders.country",
                    operator: "contains",
                    values: ["D"],
                  },
                ]
              : [ownFilter, picked("17")]),
            ...filters,
          ],
          conditions: [
            ...(name === "core.fieldSuggestions" ? [] : [{ expr: "true" }]),
            ...conditions,
          ],
        },
      });
    } finally {
      mount.unmount();
    }
  },
);

it.each(["core.submitQuery", "core.fieldSuggestions", "export.query"])(
  "sends %s from an app only for the datasets it declares",
  async (name) => {
    const asked: unknown[] = [];
    transport.mockImplementation(async (request: Request) => {
      if (request.method === "GET")
        return new Response("value\n1\n", {
          headers: { "x-answered-for": "person:viewer:1" },
        });
      asked.push(await request.json());
      return Response.json({
        columns: [],
        result: { records: [], fields: [] },
        result_id: "stored",
        next_cursor: null,
        total_rows: 0,
      });
    });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:result");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const mount = mountReport(
      document.body,
      "",
      { sales: { id: "sales", name: "sales", data_models: [], metrics: [] } },
      "light",
      "App",
      false,
      DEFAULT_NUMBER_BRAND,
    );
    const ask = (dataset: unknown) =>
      mount.call(name, {
        dataset,
        model: "orders",
        field: "country",
        q: "D",
        aql: "explore { measures { count() } }",
        input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
        format: "csv",
      });
    try {
      for (const other of ["payroll", "constructor", ["sales"], undefined])
        await expect(ask(other)).rejects.toThrow(
          "This dataset is not declared for this app",
        );
      expect(asked).toEqual([]);
      await ask("sales");
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ dataset: "sales" });
    } finally {
      mount.unmount();
    }
  },
);

it("saves no export read for anyone but the person on the screen", async () => {
  transport.mockImplementation((request: Request) =>
    Promise.resolve(
      request.method === "GET"
        ? new Response("value\n1\n", {
            headers: { "x-answered-for": "person:other:1" },
          })
        : Response.json({
            columns: [],
            result: { records: [], fields: [] },
            result_id: "stored",
            next_cursor: null,
            total_rows: 0,
          }),
    ),
  );
  const saved = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:result");
  const mount = mountReport(
    document.body,
    "",
    { sales: { id: "sales", name: "sales", data_models: [], metrics: [] } },
    "light",
    "Drawing",
    false,
    DEFAULT_NUMBER_BRAND,
    undefined,
    undefined,
    {},
    () => "person:viewer",
  );
  try {
    await expect(
      mount.call("export.query", {
        dataset: "sales",
        aql: "explore { measures { count() } }",
        input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
        format: "csv",
      }),
    ).rejects.toThrow("not read for the person on this screen");
    expect(saved).not.toHaveBeenCalled();
  } finally {
    mount.unmount();
  }
});
