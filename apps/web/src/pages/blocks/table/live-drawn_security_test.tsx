/**
 * A drawn table with columns an app answers (D17): the script draws with the
 * page's numbers first, is handed values for 200 rows at most, and is handed
 * no token and no address.
 */
import { notifyManager } from "@tanstack/react-query";
import { act, useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { pageQuery } from "../../data";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { tableQuery } from "./data";

type Data = {
  rows: Record<string, unknown>[];
  columns: Record<string, unknown>[];
};
type Drawing = { data: Data; onListening: (listens: boolean) => void };

/** What the drawing is handed, each time it draws. */
const drawn = vi.hoisted(() => ({ given: [] as unknown[] }));
vi.mock("../drawn-marks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../drawn-marks")>()),
  DrawnMarks(props: Drawing) {
    drawn.given.push(props);
    const { onListening } = props;
    useEffect(() => {
      onListening(true);
    }, [onListening]);
    return <div data-drawn />;
  },
}));

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const INPUTS = {
  rows: "shop.name",
  columns: [{ metric: "sales", dataset: "shop" }],
  live: [{ from: "purchasing.on_order", column: "units" }],
  draw: "bars",
  code: { text: "mb.onData(draw);" },
};
const PART = {
  app: "purchasing",
  part: "on_order",
  label: "Purchasing",
  origin: "https://purchasing.example.com",
  url: "https://purchasing.example.com/metrics-book/provides/on_order",
  contract: "trial-1",
  by: "shop.name",
  columns: {
    units: { type: "integer" as const, label: "On order", unit: "pcs" },
  },
};
const NAME = "purchasing.on_order.units";

afterEach(() => {
  close();
  drawn.given.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const answered = (body: unknown) =>
  vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body)));

const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 5; turn++)
      await new Promise<void>((resolve) => {
        notifyManager.schedule(resolve);
      });
  });

async function show({
  app,
  rows = [{ "shop.name": "A-1", sales: 20 }],
  masked,
  search = "",
}: {
  app: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
  rows?: Record<string, string | number>[];
  masked?: string[];
  search?: string;
}) {
  vi.stubGlobal("fetch", app);
  const token = vi.spyOn(api, "POST").mockImplementation((() =>
    Promise.resolve({
      data: { token: "part-token", expires_at: 0, permissions: [] },
      response: new Response(),
    })) as never);
  await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      // A file draws only the blocks of a page that offers its format.
      exports: ["pdf" as const],
      live_parts: { "purchasing.on_order": PART },
      sections: [{ blocks: [{ table: INPUTS }] }],
    });
    client.setQueryData(
      // A drawn block's inputs name the block (content.tsx), and they key the read.
      tableQuery(
        { ...INPUTS, block: "table" },
        FILTERS,
        null,
        undefined,
        "person:viewer",
      ).queryKey,
      {
        rows,
        key: "shop.name",
        types: {},
        data: { columns: [], rows: [] },
        formats: {},
        csv: "data:text/csv,sales",
        capped: false,
        ...(masked && { masked }),
      },
    );
  });
  await settle();
  return { token };
}

const sentToApps = (app: ReturnType<typeof answered>) =>
  app.mock.calls.filter(
    ([url]) => typeof url === "string" && url.includes("example.com"),
  );
const last = () => drawn.given.at(-1) as Drawing;
const said = () =>
  document.querySelector("[data-block=table]")?.textContent ?? "";

it("draws with its numbers first, the live column named and marked", async () => {
  await show({ app: () => new Promise<Response>(() => undefined) });
  await vi.waitFor(() => {
    expect(drawn.given.length).toBeGreaterThan(0);
  });
  const { data } = last();
  expect(data.rows[0]?.["sales"]).toBe(20);
  expect(data.rows[0]).not.toHaveProperty([NAME]);
  expect(data.columns.at(-1)).toEqual({
    name: NAME,
    kind: "live",
    heading: "On order (pcs)",
    full_name: "On order (pcs)",
    type: "integer",
    unit: "pcs",
    live: "Purchasing",
  });
});

it("gets the values when the app answers, and no token or address", async () => {
  await show({ app: answered({ rows: { "A-1": { units: 3 } } }) });
  await vi.waitFor(() => {
    expect(last().data.rows[0]?.[NAME]).toBe(3);
  });
  const handed = JSON.stringify(drawn.given);
  expect(handed).not.toContain("part-token");
  expect(handed).not.toContain("purchasing.example.com");
  expect(handed).not.toContain("trial-1");
  // The Live time and Refresh stand under the drawing, and no live cell does.
  expect(said()).toMatch(/Purchasing live \d{2}:\d{2}/u);
  expect(document.querySelector("[data-live-cell]")).toBeNull();
});

it("hands values for the first 200 rows it was given, and asks about no other", async () => {
  const app = answered({ rows: {} });
  const rows = Array.from({ length: 250 }, (_, at) => ({
    "shop.name": `R-${String(at).padStart(3, "0")}`,
    sales: 1000 - at,
  }));
  await show({ app, rows });
  await vi.waitFor(() => {
    expect(last().data.rows[0]?.[NAME]).toBeNull();
  });
  const given = last().data.rows;
  expect(given).toHaveLength(250);
  expect(given.filter((row) => Object.hasOwn(row, NAME))).toHaveLength(200);
  expect(given.slice(200).some((row) => Object.hasOwn(row, NAME))).toBe(false);
  expect(sentToApps(app)).toHaveLength(1);
  const body = sentToApps(app)[0]?.[1]?.body;
  expect(typeof body).toBe("string");
  const { keys } = JSON.parse(body as string) as { keys: string[] };
  expect([...keys].sort()).toEqual(
    given
      .slice(0, 200)
      .map((row) => String(row["shop.name"]))
      .sort(),
  );
});

it("says under the drawing that the app isn't answering", async () => {
  await show({ app: answered({ rows: { "A-1": { units: "three" } } }) });
  await vi.waitFor(() => {
    expect(said()).toContain("Purchasing isn't answering");
  });
  expect(said()).toContain("Try again");
  expect(last().data.rows[0]).not.toHaveProperty([NAME]);
});

it("sends no key of rows that came masked, and hands no live column", async () => {
  const app = answered({ rows: {} });
  const { token } = await show({ app, masked: ["shop.name"] });
  await vi.waitFor(() => {
    expect(drawn.given.length).toBeGreaterThan(0);
  });
  expect(sentToApps(app)).toEqual([]);
  expect(token).not.toHaveBeenCalledWith(
    "/api/v1/apps/{name}/token",
    expect.anything(),
  );
  expect(last().data.columns.some((column) => "live" in column)).toBe(false);
  expect(said()).toContain(
    "Columns from Purchasing are left out: this table's rows are masked.",
  );
});

it("is drawn without them in a file, which says what is missing", async () => {
  const app = answered({ rows: {} });
  await show({ app, search: "?export=pdf" });
  await vi.waitFor(() => {
    expect(said()).toContain(
      "Live columns from Purchasing are not in this file.",
    );
  });
  expect(last().data.columns.some((column) => "live" in column)).toBe(false);
  expect(sentToApps(app)).toEqual([]);
});
