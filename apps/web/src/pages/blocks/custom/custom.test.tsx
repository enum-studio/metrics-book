import {
  applyLine,
  pageReadQuery,
  parseLine,
  startSnapshot,
} from "../../page-read";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient } from "@tanstack/react-query";
import { tileQuery, trendQuery, noticeQuery } from "../data";
import { alertsQuery } from "../alerts/data";
import { customDataQuery } from "./data";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { mountReport, reportTheme } from "../../../reports/host";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { pageQuery } from "../../data";
import { meQuery } from "../../../shell/theme";
import { blockPlugin, runBlockAction } from "./bridge";
import { CustomFrame, blockDefinition } from ".";
import { PreviewFrame } from "../../preview-context";
import { tableQuery } from "../table/data";
import { recordsQuery } from "../records/data";
import { record } from "../records/fixtures";

const filters = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const props = {
  inputs: {},
  filters,
  parameter: { name: "partner", dimension: "partners.partner", value: "P-1" },
  width: "half",
  theme: "light",
} as const;

it.each(["kpi_tiles", "trend", "notice"])(
  "rekeys the custom %s host without actions or annotations on each identity change",
  async (block) => {
    const { client } = await openAt("/pages/sales/overview", (cache) => {
      cache.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        sections: [
          {
            blocks: [
              {
                [block]: {
                  draw: "metric",
                  code: { text: "" },
                  ...(block === "notice"
                    ? { metric: { dataset: "shop", metric: "sales" } }
                    : {
                        metrics: [{ dataset: "shop", metric: "sales" }],
                        annotations: false,
                      }),
                },
              },
            ],
          },
        ],
      });
    });
    try {
      const scopes = () =>
        client
          .getQueryCache()
          .findAll({ queryKey: ["pages", "custom-data"] })
          .filter((query) => query.getObserversCount() > 0)
          .map((query) => query.queryKey.at(-1));
      expect(scopes()).toEqual(["person:viewer"]);
      const previous = client.getQueryData(meQuery.queryKey);
      if (previous === undefined) throw new Error("The test needs a viewer");
      act(() => {
        client.setQueryData(meQuery.queryKey, {
          ...previous,
          id: "other-person",
        });
      });
      await vi.waitFor(() => {
        expect(scopes()).toEqual(["person:other-person"]);
      });
      act(() => {
        client.setQueryData(meQuery.queryKey, {
          ...previous,
          kind: "anonymous",
          id: "anonymous",
          name: "Public demo",
          email: "",
        });
      });
      await vi.waitFor(() => {
        expect(scopes()).toEqual(["anonymous"]);
      });
    } finally {
      close();
    }
  },
);

it("draws the declared table result with raw metadata and live record columns", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  const inputs = {
    block: "table",
    rows: "partners.partner",
    columns: [
      { record: "note", show: "latest" },
      { record: "note", show: "count" },
    ],
  };
  const result = {
    rows: [{ "partners.partner": "Acme", "partners.id": "p1" }],
    key: "partners.id",
    formats: {},
    types: {},
    csv: "/result.csv",
    capped: false,
    data: {
      columns: [
        {
          name: "d0",
          db_type: "TEXT",
          adhoc: true,
          fieldName: "d0",
          isMeasure: false,
          label: "Partner",
        },
      ],
      rows: [["Acme", "p1"]],
    },
  };
  client.setQueryData(
    tableQuery(inputs, filters, props.parameter, undefined, "person:viewer")
      .queryKey,
    result,
  );
  client.setQueryData(recordsQuery("note", ["p1"], "person:viewer").queryKey, {
    records: [
      { ...record("older", "2026-11-20", "Older"), key: "p1" },
      { ...record("latest", "2026-11-24", "Latest"), key: "p1" },
    ],
  });
  const answer = await client.query(
    customDataQuery({ ...props, inputs }, undefined, "person:viewer"),
  );
  expect(answer).toMatchObject({
    datasets: {},
    data: {
      data: result.data,
      rows: [
        {
          "partners.partner": "Acme",
          "record:note": "Latest",
          "record:note_count": 2,
        },
      ],
    },
  });
  client.clear();
});

it("gives a drawn table script its CSV URL and keeps inline download state out of its data", async () => {
  const client = new QueryClient();
  const viewer = "person:viewer";
  const key = pageReadQuery("partners/overview", {}, null, viewer).queryKey;
  const blockProps = {
    ...props,
    parameter: null,
    inputs: { block: "table", rows: "partners.name", draw: "partners" },
  };
  const scriptData = (id: string | null) => {
    const snapshot = applyLine(
      startSnapshot(),
      parseLine(
        JSON.stringify({
          block: "0.0",
          part: "table",
          answer: {
            result_id: id,
            next_cursor: null,
            total_rows: 1,
            request_id: "reader-request",
            result: { fields: ["row"], records: [["Acme"]] },
            columns: [{ name: "row", semantic_type: "text" }],
            table_layout: {
              dataset: "partners",
              key: "partners.name",
              fields: [{ name: "partners.name", alias: "row" }],
            },
          },
        }),
      ),
    );
    client.setQueryData(key, snapshot);
    return client.query(
      customDataQuery(blockProps, undefined, viewer, undefined, {
        block: "0.0",
        read: { key, generation: snapshot.generation },
      }),
    );
  };
  await expect(scriptData(null)).rejects.toThrow("CSV");
  const { data } = await scriptData("table-result");
  const mount = mountReport(
    document.body,
    blockDefinition(
      "document.body.textContent = JSON.stringify([Anfra.block.data.csv, Anfra.block.data.rows]);",
    ),
    {},
    "light",
    "Drawing",
    false,
    DEFAULT_NUMBER_BRAND,
    { plugins: [blockPlugin(blockProps, data, [])] },
  );
  const frame = mount.frame.contentDocument;
  if (!frame) throw new Error("Missing drawing frame");
  try {
    // jsdom does not load srcdoc. Run its scripts in their frame and in order.
    const source = new DOMParser().parseFromString(
      mount.frame.srcdoc,
      "text/html",
    );
    for (const entry of source.scripts) {
      const script = frame.createElement("script");
      for (const { name, value } of entry.attributes)
        script.setAttribute(name, value);
      script.textContent = entry.textContent;
      (entry.parentElement === source.head ? frame.head : frame.body).append(
        script,
      );
    }
    expect(frame.body.textContent).toBe(
      JSON.stringify([
        "/api/v1/query-results/table-result.csv",
        [{ "partners.name": "Acme" }],
      ]),
    );
  } finally {
    mount.unmount();
    client.clear();
  }
});

it("passes the block's data, filters, parameter, width and report theme tokens into the frame", () => {
  const style = document.createElement("style");
  style.textContent = ":root { --mb-ink: CanvasText; }";
  document.head.append(style);
  const data = [
    { columns: [{ name: "value", db_type: "DECIMAL" }], rows: [["123.456"]] },
  ];
  const mount = mountReport(
    document.body,
    blockDefinition("document.body.dataset.drawn = 'yes';"),
    {},
    "light",
    "Drawing",
    false,
    DEFAULT_NUMBER_BRAND,
    { plugins: [blockPlugin(props, data, [])] },
  );
  try {
    expect(mount.frame.srcdoc).toContain('"value","db_type":"DECIMAL"');
    expect(mount.frame.srcdoc).toContain('"123.456"');
    expect(mount.frame.srcdoc).toContain('"dimension":"partners.partner"');
    expect(mount.frame.srcdoc).toContain('"width":"half"');
    expect(mount.frame.srcdoc).toContain('"filters":');
    expect(reportTheme("light").tokens["color-fg"]).toBe("CanvasText");
  } finally {
    mount.unmount();
    style.remove();
  }
});

it("refuses undeclared actions before any request reaches the API", async () => {
  await expect(
    runBlockAction(
      ["add_note"],
      { name: "delete_all", body: { entity_key: "P-1", fields: {} } },
      new AbortController().signal,
    ),
  ).rejects.toThrow("not declared");
  await expect(
    runBlockAction(
      [],
      { name: "../add_note", body: {} },
      new AbortController().signal,
    ),
  ).rejects.toThrow();
});

it.each(["/report-frame", "/report-preview-frame"] as const)(
  "passes snapshot mode to the drawing in %s and keeps it mounted on theme changes",
  async (path) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const data: unknown[] = [];
    const datasets = {};
    const actions: string[] = [];
    const render = (theme: "light" | "dark") => (
      <CustomFrame
        {...props}
        theme={theme}
        script="document.body.textContent = 'Chart';"
        data={data}
        datasets={datasets}
        actions={actions}
        brand={DEFAULT_NUMBER_BRAND}
      />
    );
    act(() => {
      root.render(
        <PreviewFrame.Provider value={path}>
          {render("light")}
        </PreviewFrame.Provider>,
      );
    });
    const frame = container.querySelector("iframe");
    if (frame === null) throw new Error("Frame missing");
    const doc = frame.contentDocument;
    if (doc === null) throw new Error("Host document missing");
    const html = doc.createElement("html");
    html.append(doc.createElement("head"), doc.createElement("body"));
    doc.replaceChildren(html);
    await act(() => frame.dispatchEvent(new Event("load")));
    const drawing = frame.contentDocument?.querySelector("iframe");
    expect(drawing).not.toBeNull();
    expect(drawing?.srcdoc).toContain(
      `"snapshot":${String(path === "/report-preview-frame")}`,
    );
    // Named for a screen reader, with no title for the browser to show on hover.
    for (const each of [frame, drawing]) {
      expect(each?.getAttribute("aria-label")).toBe("Drawing");
      expect(each?.hasAttribute("title")).toBe(false);
    }
    const message = new Promise<unknown>((resolve) =>
      drawing?.contentWindow?.addEventListener(
        "message",
        (event) => {
          resolve(event.data);
        },
        { once: true },
      ),
    );
    act(() => {
      root.render(
        <PreviewFrame.Provider value={path}>
          {render("dark")}
        </PreviewFrame.Provider>,
      );
    });
    expect(frame.contentDocument?.documentElement.style.colorScheme).toBe(
      "dark",
    );
    expect(await message).toMatchObject({
      type: "anfra:event",
      name: "anfra.theme",
      payload: { scheme: "dark" },
    });
    expect(frame.contentDocument?.querySelector("iframe")).toBe(drawing);
    act(() => {
      root.unmount();
    });
    container.remove();
  },
);

it("bounds raw query and export bridge calls to the block's datasets", async () => {
  const mount = mountReport(
    document.body,
    blockDefinition(""),
    {},
    "light",
    "Drawing",
    false,
    DEFAULT_NUMBER_BRAND,
    { plugins: [blockPlugin(props, [], [])] },
  );
  try {
    for (const name of [
      "core.submitQuery",
      "core.fieldSuggestions",
      "export.query",
    ])
      await expect(mount.call(name, { dataset: "hidden" })).rejects.toThrow(
        "not declared on the block",
      );
  } finally {
    mount.unmount();
  }
});

it("uses the built-in data readers and their cached results for level 2", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  const metric = { dataset: "sales", metric: "net_sales" };
  const columns = [
    {
      adhoc: true,
      name: "value",
      db_type: "DECIMAL",
      type: "number",
      fieldName: "value",
      isMeasure: true,
      label: "Value",
    },
  ];
  const rows = [["42"]];
  const tile = {
    data: {
      current: { value: 42, columns, rows },
      comparison: null,
      spark: null,
    },
    label: "Sales",
    format: null,
    direction: null,
    value: 42,
    comparison: null,
    spark: [],
  };
  const trend = {
    data: { current: { points: [], columns, rows }, previous: null },
    label: "Sales",
    format: null,
    direction: null,
    current: [{ date: "2026-11-24", value: 42 }],
    previous: [],
  };
  const notice = {
    format: null,
    value: 42,
    data: { value: 42, columns, rows },
  };
  const alerts = { alerts: [] };
  client.setQueryData(
    tileQuery(metric, filters, props.parameter, true, {
      viewer: "person:viewer",
    }).queryKey,
    tile,
  );
  client.setQueryData(
    trendQuery(metric, filters, props.parameter, "week", false, {
      viewer: "person:viewer",
    }).queryKey,
    trend,
  );
  client.setQueryData(
    noticeQuery(metric, filters, props.parameter, { viewer: "person:viewer" })
      .queryKey,
    notice,
  );
  client.setQueryData(
    alertsQuery(["sales_down"], "person:viewer").queryKey,
    alerts,
  );
  for (const [inputs, expected] of [
    [{ block: "kpi_tiles", metrics: [metric], sparkline: true }, [tile]],
    [
      {
        block: "trend",
        metrics: [metric],
        grain: "week",
        compare: false,
        annotations: false,
      },
      [trend],
    ],
    [{ block: "notice", metric }, [notice]],
    [{ block: "alerts", rules: ["sales_down"] }, alerts],
  ] as const) {
    const result = await client.query(
      customDataQuery({ ...props, inputs }, undefined, "person:viewer"),
    );
    expect(result).toEqual({ data: expected, datasets: {} });
  }
  await expect(
    client.query(
      customDataQuery({
        ...props,
        inputs: { block: "unknown" },
      }),
    ),
  ).rejects.toThrow("no shared data reader");
  client.clear();
});

it("gives block text a sans-serif font when the theme sends none", () => {
  const style = blockDefinition("").match(/<style>(.*?)<\/style>/u)?.[1];
  expect(style).toContain("font:var(--anfra-type-body,");
  expect(style).toMatch(/sans-serif\)\}/u);
});

it.each([
  [{}, "320px"],
  [{ height: 1008 }, "1008px"],
])("draws a block with inputs %o %s high", (inputs, height) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      <CustomFrame
        {...props}
        inputs={inputs}
        script=""
        data={[]}
        datasets={{}}
        actions={[]}
        brand={DEFAULT_NUMBER_BRAND}
      />,
    );
  });
  expect(container.querySelector("iframe")?.style.height).toBe(height);
  act(() => {
    root.unmount();
  });
});
