import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient } from "@tanstack/react-query";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { treeQuery } from "../../../api/catalog";
import { metricQuery } from "../../../catalog/values/queries";
import { brandQuery, parseBrand } from "../../../shell/brand";
import { DEFAULT_LOOK } from "../../../shell/brand-look.fixture";
import { pageQuery, type Page } from "../../data";
import { PagePreview } from "../../preview-page";
import { previewRoot } from "../../preview-root";
import { pageSettled } from "../../settled";
import { close, PAGE } from "../../test-open";
import {
  button,
  downloads,
  notes,
  open,
  press,
  rows,
  settle,
  TABLE,
} from "./test-breakdown";
import { answer, METRICS, PARTS, parts, served } from "./test-breakdown-client";

vi.mock("../../../api/client", async (importOriginal) =>
  (await import("./test-breakdown-client")).breakdownClient(
    await importOriginal<typeof import("../../../api/client")>(),
  ),
);
/** The parts a drawing hands its script, by their row's key. */
const drawn = vi.hoisted(() => ({
  parts: undefined as Record<string, Record<string, unknown>[]> | undefined,
}));
// The drawing's own frame needs a browser; what stands beside it does not.
vi.mock("../drawn-marks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../drawn-marks")>()),
  // Says what the frame says of its script.
  DrawnMarks({
    script,
    data,
    onListening,
  }: {
    script: string;
    data: { parts?: typeof drawn.parts };
    onListening: (listens: boolean) => void;
  }) {
    drawn.parts = data.parts;
    useEffect(() => {
      onListening(script.includes("mb.onData"));
    }, [script, onListening]);
    return <div data-drawn />;
  },
}));
// jsdom draws no fonts, so only the marker is left out, not what decides it.
vi.mock("../../settled", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../settled")>()),
  watchPageSettled: () => () => undefined,
}));

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

/** The page as the renderer of a file draws it, with the filters it was asked with. */
async function draw(
  exportFormat: "pdf" | "pptx",
  filters: Record<string, string | string[]>,
  table: Record<string, unknown> = TABLE,
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const item = (label: string, rollup: string) => ({
    label,
    format: "#,##0.##",
    tags: ["unit:count", `rollup:${rollup}`],
    values: { date: "orders.ordered_at" },
  });
  client.setQueryData(pageQuery(PAGE.path, "renderer").queryKey, {
    ...PAGE,
    exports: ["pdf", "pptx"],
    reference_date: "2026-11-24",
    sections: [{ blocks: [{ table }] }],
  } as unknown as Page);
  // The renderer reads each metric itself; that is metadata, no data.
  for (const [metric, described] of [
    ["net_sales", item("Net sales", "sum")],
    ["customers", item("Customers", "distinct")],
    ["rating", item("Rating", "average")],
  ] as const)
    client.setQueryData(
      [...metricQuery(`shop.${metric}`).queryKey, "preview:person"],
      { ...described, name: `shop.${metric}` },
    );
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains: [],
    datasets: [],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
  });
  const preview = previewRoot(client, () => (
    <PagePreview
      client={client}
      parameters={{ path: PAGE.path, theme: "light", filters, exportFormat }}
    />
  ));
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(preview.element);
    await preview.router.load();
  });
  // The page is drawn once its own data has come; its table reads after that.
  await act(() =>
    vi.waitFor(() => {
      expect(document.querySelector("main")).not.toBeNull();
    }),
  );
  await settle();
  return client;
}
const names = () => rows().map(([name]) => name);

it.each(["pdf", "pptx"] as const)(
  "draws the rows a %s was asked with, and says which stay closed",
  async (format) => {
    await draw(format, { "table.0.0.open": ["Footwear"] });
    expect(served.queries).toHaveLength(1);
    expect(names()).toEqual([
      "Footwear",
      "Boots",
      "Sneakers",
      "No value",
      "Parts by sub category overlap in Customers: they can add up to more than Footwear.",
      "Bags",
      "Parts by sub category are not shown for 1 of 2 rows.",
    ]);
    expect(document.querySelectorAll("tr.data-part")).toHaveLength(3);
  },
);

it("reads no part for a file with every row closed, and says so", async () => {
  const client = await draw("pdf", {});
  expect(served.queries).toEqual([]);
  expect(names()).toEqual([
    "Footwear",
    "Bags",
    "Parts by sub category are not shown.",
  ]);
  expect(pageSettled(client)).toBe("passed");
});

it("writes a refusal into the file, and fails a file whose parts did not come", async () => {
  served.answer = () => ({
    status: 403,
    body: {
      error: "masked_field_use",
      message: "products.sub_category is masked for you.",
    },
  });
  const refused = await draw("pdf", { "table.0.0.openall": "1" });
  expect(names()).toContain("products.sub_category is masked for you.");
  expect(document.querySelector(".data-part")).toBeNull();
  expect(pageSettled(refused)).toBe("passed");
  act(() => root?.unmount());
  // A row rule the parts could not prove is a refusal too; another is not.
  for (const [field, state] of [
    ["row_rules", "passed"],
    ["dataset", "failed"],
  ] as const) {
    served.answer = () => ({
      status: 403,
      body: {
        error: "forbidden",
        message: "No.",
        field,
        value: null,
        rule: null,
        suggestion: null,
      },
    });
    const ruled = await draw("pdf", { "table.0.0.openall": "1" });
    expect(pageSettled(ruled)).toBe(state);
    act(() => root?.unmount());
  }
  served.answer = () => ({
    status: 503,
    body: { error: "busy", message: "Busy" },
  });
  const broken = await draw("pdf", { "table.0.0.openall": "1" });
  expect(pageSettled(broken)).toBe("failed");
  // A limit is said on the screen, but a file is not finished with it.
  act(() => root?.unmount());
  served.answer = () => ({
    status: 400,
    body: { error: "answer_too_large", message: "Too large." },
  });
  const limited = await draw("pdf", { "table.0.0.openall": "1" });
  expect(pageSettled(limited)).toBe("failed");
});

it("says in a file that the data was published again while it was read", async () => {
  served.again = [
    ["Footwear", 30],
    ["Bags", 7],
  ];
  await draw("pdf", { "table.0.0.openall": "1" });
  // Once for the table, however many rows stand open.
  expect(names().filter((name) => name?.includes("published again"))).toEqual([
    "The data was published again while these parts were read. Read them once more.",
  ]);
  expect(names().join()).not.toContain("Does not add up");
});

it("downloads the parts of the open rows, and says of each line what it is", async () => {
  let written = "";
  vi.stubGlobal("Blob", function ([text]: string[]) {
    written = text ?? "";
  });
  vi.stubGlobal(
    "URL",
    Object.assign(URL, {
      createObjectURL: () => "blob:test",
      revokeObjectURL: () => undefined,
    }),
  );
  await open("", TABLE, { csv: true });
  // With every row closed the file is the server's own: a link.
  await downloads();
  expect(document.querySelector("a[data-csv]")).not.toBeNull();
  expect(() => button("Download CSV")).toThrow();
  await downloads();
  await press("Show Footwear by sub category");
  await downloads();
  await press("Download CSV");
  expect(written.split("\r\n")).toEqual([
    `level,category,sub_category,${METRICS.join(",")}`,
    "parent,Footwear,,30,12,4.5",
    "part,Footwear,Sneakers,10,6,4.1",
    "part,Footwear,Boots,18,9,4.8",
    "part,Footwear,,2,1,",
    "closed,Bags,,8,5,4",
    "",
  ]);
});

it("waits with the download until the parts are there, and leaves a row without them closed", async () => {
  let release: (() => void) | undefined;
  served.answer = () =>
    new Promise((resolve) => {
      release = () => {
        resolve(parts());
      };
    });
  await open("?table.0.0.open=Footwear", TABLE, { csv: true });
  await downloads();
  expect(button("Download CSV").disabled).toBe(true);
  release?.();
  await settle();
  expect(button("Download CSV").disabled).toBe(false);
});

const DRAWN = {
  ...TABLE,
  draw: "bars",
  code: { text: "draw(Anfra.block); mb.onData(draw);" },
};
const DEAF = { ...DRAWN, code: { text: "draw(Anfra.block);" } };

it("says beside a drawing what the table says of an open row's parts", async () => {
  const metric = (label: string, rollup: string[]) => ({
    label,
    format: "#,##0.##",
    tags: ["unit:count", ...rollup],
    values: { date: "orders.ordered_at" },
  });
  await open("?table.0.0.openall=1", DRAWN, {
    metric_descriptors: {
      viewer: "person:viewer",
      items: {
        "shop.net_sales": metric("Net sales", ["rollup:sum"]),
        "shop.customers": metric("Customers", ["rollup:distinct"]),
        "shop.rating": metric("Rating", []),
      },
    },
  });
  expect(document.querySelector("[data-drawn]")).not.toBeNull();
  // What holds of both rows is said once; a difference names its row.
  expect(notes()).toEqual([
    "Parts by sub category overlap in Customers: they can add up to more than Footwear.",
    "Not checked: whether the parts of Rating add up.",
    "Bags: Does not add up: the parts make 7 in Net sales, not 8.",
  ]);
  await press("Close all");
  expect(notes()).toEqual([]);
});

it("reads an open row's missing count as 0 on a statement's page, in the order and for a script that listens", async () => {
  const report = (table: Record<string, unknown>) =>
    ({
      sections: [{ blocks: [{ table }] }, { blocks: [{ statement: {} }] }],
    }) as unknown as Partial<Page>;
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [
      ["Bags", "Totes", 8, 5, 4],
      ["Bags", "Wallets", null, 2, null],
    ]),
  });
  const smallest = { sort: "net_sales", direction: "asc" };
  await open("?table.0.0.open=Bags", TABLE, report({ ...TABLE, ...smallest }));
  // A missing value stands last in either order, and a 0 where it belongs.
  expect(
    [...document.querySelectorAll(".data-part")].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    ),
  ).toEqual([
    ["Wallets", "0", "2", "No value"],
    ["Totes", "8", "5", "4"],
  ]);
  close();
  await open("?table.0.0.open=Bags", DRAWN, report(DRAWN));
  expect(drawn.parts?.["Bags"]).toEqual([
    expect.objectContaining({ net_sales: 8, customers: 5 }),
    expect.objectContaining({ net_sales: 0, customers: 2, rating: null }),
  ]);
});

it("says once for the whole drawing that the parts of its open rows overlap", async () => {
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [
      ["Footwear", "Sneakers", 10, 6, 4.1],
      ["Footwear", "Boots", 18, 9, 4.8],
      ["Bags", "Totes", 7, 5, 4],
      ["Bags", "Boots", 7, 5, 4],
    ]),
  });
  await open("?table.0.0.openall=1", {
    ...DRAWN,
    breakdown: { by: "products.sub_category", kind: "several" },
  });
  expect(notes()).toEqual([
    "Parts by sub category overlap: they can add up to more than their row.",
  ]);
});

it.each(["pdf", "pptx"] as const)(
  "counts every row a drawing holds in a %s, not the table's first page",
  async (format) => {
    await draw(
      format,
      { "table.0.0.open": ["Bags"] },
      { ...DRAWN, page_size: 1 },
    );
    expect(document.querySelector("[data-drawn]")).not.toBeNull();
    expect(document.querySelector("[data-parts-left]")?.textContent).toBe(
      "Parts by sub category are not shown for 1 of 2 rows.",
    );
    expect(notes()).toEqual([
      "Bags: Does not add up: the parts make 7 in Net sales, not 8.",
    ]);
  },
);

it.each([
  ["pdf", false],
  ["pdf", true],
  ["pptx", false],
  ["pptx", true],
] as const)(
  "prints a script that does not listen alone in a %s (totals: %s)",
  async (format, totals) => {
    served.total = answer(
      ["net_sales", "customers", "rating"],
      [[38, 17, 4.3]],
    );
    const within = () => {
      const block = document.querySelector("[data-block=table]");
      return [
        block?.textContent,
        block?.querySelectorAll("button, a, select, input, table").length,
      ];
    };
    const filters = { "table.0.0.open": ["Bags"] };
    await draw(format, filters, { ...DEAF, totals });
    expect(document.querySelector("[data-drawn]")).not.toBeNull();
    expect(within()).toEqual(["", 0]);
    act(() => root?.unmount());
    // One that listens has its Total and its notes there.
    await draw(format, filters, { ...DRAWN, totals });
    expect(document.querySelectorAll("[data-block=table] table")).toHaveLength(
      totals ? 1 : 0,
    );
    expect(document.querySelector("[data-parts-left]")).not.toBeNull();
  },
);
