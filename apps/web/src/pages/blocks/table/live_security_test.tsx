/**
 * A table with columns an app answers (D17): the page's own numbers never wait
 * for the app, a key that is masked or missing never leaves, and what the app
 * sends is drawn as text in its own column or not at all.
 */
import {
  notifyManager,
  QueryClientProvider,
  type QueryClient,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { pageQuery } from "../../data";
import { pageFilters } from "../../filters";
import { close, csvWritten, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { actionSendQuery, ActionSendStatus } from "./action-send";
import { tableQuery } from "./data";

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const INPUTS = {
  rows: "shop.name",
  columns: [{ metric: "sales", dataset: "shop" }],
  live: [
    { from: "purchasing.on_order", column: "units" },
    { from: "purchasing.on_order", column: "note" },
  ],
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
    units: { type: "integer" as const, label: "On order" },
    note: { type: "text" as const, label: "Note" },
  },
};
const HELD = { live_parts: { "purchasing.on_order": PART } };

afterEach(() => {
  close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const answered = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body, { status })));

async function show({
  app,
  live = HELD,
  inputs = INPUTS,
  masked,
  key = "shop.name",
  expires = 0,
  types = {},
  csv = null,
  rows = [
    { "shop.name": "A-1", sales: 20 },
    { "shop.name": null, sales: 10 },
  ],
}: {
  app: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
  live?: object;
  inputs?: typeof INPUTS;
  masked?: string[];
  /** The column the table's own rows are read by. */
  key?: string;
  /** When the token ends, in seconds; a token long gone is asked for again. */
  expires?: number;
  types?: Record<string, string>;
  /** The api's own file of the rows; without one the browser writes it. */
  csv?: string | null;
  rows?: Record<string, string | number | null>[];
}) {
  vi.stubGlobal("fetch", app);
  const token = vi.spyOn(api, "POST").mockImplementation((() =>
    Promise.resolve({
      data: { token: "part-token", expires_at: expires, permissions: [] },
      response: new Response(),
    })) as never);
  const page = {
    ...PAGE,
    ...live,
    sections: [{ blocks: [{ table: inputs }] }],
  };
  const { client } = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
    client.setQueryData(
      tableQuery(inputs, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows,
        key,
        types,
        data: { columns: [], rows: [] },
        formats: {},
        csv,
        capped: false,
        ...(masked && { masked }),
      },
    );
  });
  await settle();
  return { client, token };
}
const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 5; turn++)
      await new Promise<void>((resolve) => {
        notifyManager.schedule(resolve);
      });
  });
/** The calls that left for an app, apart from the page's own. */
const sentToApps = (app: ReturnType<typeof answered>) =>
  app.mock.calls.filter(
    ([url]) => typeof url === "string" && url.includes("example.com"),
  );
const TOKEN = "/api/v1/apps/{name}/token";
const table = () => document.querySelector("[data-block=table]");
const said = () => table()?.textContent ?? "";
const cells = () =>
  [...(table()?.querySelectorAll("[data-live-cell]") ?? [])].map(
    (cell) => cell.textContent,
  );
const liveQueries = (client: QueryClient) =>
  client.getQueryCache().findAll({ queryKey: ["live"] });

it("draws the page's numbers while the app hangs", async () => {
  await show({ app: () => new Promise<Response>(() => undefined) });
  expect(said()).toContain("A-1");
  expect(said()).toContain("20");
  expect(said()).toContain("On order");
  expect(said()).toContain("Purchasing loading");
  expect(table()?.querySelector("[data-live-loading]")).not.toBeNull();
  // The app's name heads its columns, which name themselves and no more.
  const band = table()?.querySelector('th[scope="colgroup"]');
  expect(band?.getAttribute("aria-label")).toBe("Purchasing, live");
  expect(band?.getAttribute("colspan")).toBe("2");
  expect(said()).not.toContain("· live");
});

it("asks with a token for that part alone, and never about a missing key", async () => {
  const app = answered({
    rows: { "A-1": { units: 3, note: "<img src=x onerror=alert(1)>" } },
  });
  const { client, token } = await show({ app });
  await vi.waitFor(() => {
    expect(cells()).toContain("3");
  });
  expect(token).toHaveBeenCalledWith(
    TOKEN,
    expect.objectContaining({
      params: { path: { name: "purchasing" } },
      body: expect.objectContaining({
        person: "viewer",
        origin: "https://purchasing.example.com",
        part: "on_order",
      }) as unknown,
    }),
  );
  expect(sentToApps(app)[0]?.[1]?.body).toBe(
    JSON.stringify({ contract: "trial-1", keys: ["A-1"] }),
  );
  // Text stays text.
  expect(cells()).toContain("<img src=x onerror=alert(1)>");
  expect(table()?.querySelector("img")).toBeNull();
  expect(said()).toMatch(/Purchasing live \d{2}:\d{2}/u);
  // Neither the answer nor the token is kept past this tab's memory.
  const [query] = liveQueries(client);
  const keep = query?.meta?.["keep"] as () => boolean;
  expect(keep()).toBe(false);
  expect(JSON.stringify([...(query?.queryKey ?? [])])).not.toContain(
    "part-token",
  );
});

it.each([
  ["a wrong type", answered({ rows: { "A-1": { units: "three" } } })],
  ["another shape", answered([])],
  ["a refusal", answered({ error: "invalid_token" }, 401)],
  ["too much", answered({ rows: {}, padding: "x".repeat(512 * 1024) })],
])("says the app isn't answering after %s", async (_name, app) => {
  await show({ app });
  await vi.waitFor(() => {
    expect(said()).toContain("Purchasing isn't answering");
  });
  expect(said()).toContain("Try again");
  expect(said()).toContain("20");
  expect(said()).not.toContain("three");
});

it("says it once, in the band, and leaves the cells empty", async () => {
  await show({ app: answered([]) });
  await vi.waitFor(() => {
    expect(said()).toContain("Purchasing isn't answering");
  });
  expect(table()?.querySelectorAll("[data-live-silent]")).toHaveLength(1);
  // One thing to hear for the app, and nothing for a cell.
  expect(table()?.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(cells()).toEqual(["", "", "", ""]);
});

it("says None only where the app answered that there is nothing", async () => {
  await show({
    app: answered({ rows: { "A-1": { units: null } } }),
    rows: [
      { "shop.name": "A-1", sales: 20 },
      { "shop.name": "B-2", sales: 10 },
    ],
  });
  await vi.waitFor(() => {
    // Its note was left out of the row, and B-2 of the answer.
    expect(cells()).toEqual(["None", "", "", ""]);
  });
});

it("gives each app a band of its own, its columns standing together", async () => {
  await show({
    app: answered({ rows: {} }),
    live: {
      live_parts: {
        "purchasing.on_order": {
          ...PART,
          columns: { units: PART.columns.units },
        },
        "ads.spend": {
          ...PART,
          app: "ads",
          part: "spend",
          label: "Ads",
          columns: { note: { type: "text", label: "Campaign" } },
        },
      },
    },
    inputs: {
      ...INPUTS,
      live: [
        { from: "purchasing.on_order", column: "units" },
        { from: "ads.spend", column: "note" },
      ],
    },
  });
  const bands = [...(table()?.querySelectorAll('th[scope="colgroup"]') ?? [])];
  expect(bands.map((band) => band.getAttribute("aria-label"))).toEqual([
    "Purchasing, live",
    "Ads, live",
  ]);
});

it("asks every part of the app again from one Try again", async () => {
  const app = answered([]);
  await show({
    app,
    live: {
      live_parts: {
        "purchasing.on_order": PART,
        "purchasing.stock": {
          ...PART,
          part: "stock",
          url: `${PART.origin}/metrics-book/provides/stock`,
          columns: { note: PART.columns.note },
        },
      },
    },
    inputs: {
      ...INPUTS,
      live: [
        { from: "purchasing.on_order", column: "units" },
        { from: "purchasing.stock", column: "note" },
      ],
    },
  });
  await vi.waitFor(() => {
    expect(said()).toContain("Purchasing isn't answering");
  });
  expect(sentToApps(app)).toHaveLength(2);
  act(() => {
    [...(table()?.querySelectorAll("button") ?? [])]
      .find((button) => button.textContent === "Try again")
      ?.click();
  });
  await vi.waitFor(() => {
    expect(sentToApps(app)).toHaveLength(4);
  });
});

it("sends no key of rows that came masked, and says so", async () => {
  const app = answered({ rows: {} });
  const { token } = await show({ app, masked: ["shop.name"] });
  expect(sentToApps(app)).toEqual([]);
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  expect(said()).toContain(
    "Columns from Purchasing are left out: this table's rows are masked.",
  );
  expect(said()).not.toContain("On order");
});

it("says in one line what a missing permission leaves out", async () => {
  const app = answered({ rows: {} });
  const { token } = await show({
    app,
    live: { live_left_out: [{ app: "purchasing", label: "Purchasing" }] },
  });
  expect(sentToApps(app)).toEqual([]);
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  expect(table()?.querySelectorAll("[data-live-note]")).toHaveLength(1);
  expect(said()).toContain(
    "What comes from Purchasing is left out here: you don't have access to it.",
  );
  expect(cells()).toEqual([]);
});

it("draws nothing and says nothing where the page names no app", async () => {
  const app = answered({ rows: {} });
  await show({ app, live: {} });
  expect(sentToApps(app)).toEqual([]);
  expect(said()).not.toContain("Purchasing");
});

it("sends no token to an address off the app's origin", async () => {
  const app = answered({ rows: {} });
  const { token } = await show({
    app,
    live: {
      live_parts: {
        "purchasing.on_order": { ...PART, url: "https://other.example.com/x" },
      },
    },
  });
  await vi.waitFor(() => {
    expect(said()).toContain("Purchasing isn't answering");
  });
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  expect(sentToApps(app)).toEqual([]);
});

it("offers no sort by a live column and leaves it out of the CSV", async () => {
  await show({ app: answered({ rows: { "A-1": { units: 3 } } }) });
  const options = [
    ...document.querySelectorAll('select[aria-label="Sort rows"] option'),
  ].map((option) => option.textContent);
  expect(options.join()).not.toContain("On order");
  const live = [
    ...(table()?.querySelectorAll('th[data-mb-live="cell"]') ?? []),
  ];
  expect(live).toHaveLength(2);
  for (const head of live) {
    expect(head.querySelector("button")).toBeNull();
    expect(head.getAttribute("aria-sort")).toBeNull();
  }
  expect(await csvWritten()).not.toContain("On order");
});

const NOT_HERE = "Live columns from Purchasing are not in this file.";

it("says in the CSV the browser writes that the live columns are not in it", async () => {
  await show({
    app: answered({ rows: { "A-1": { units: 3 } } }),
    types: { "shop.name": "string", sales: "number" },
  });
  const [head, ...lines] = (await csvWritten())?.split("\r\n") ?? [];
  expect(head?.endsWith(`,sales,${NOT_HERE}`)).toBe(true);
  expect(lines).toEqual(["A-1,20,", ",10,", ""]);
});

it("says it in the api's own CSV too, from the same request", async () => {
  await show({
    app: answered({ rows: {} }),
    csv: "/api/v1/query-results/r1.csv",
  });
  const got = vi.spyOn(api, "GET").mockImplementation((() =>
    Promise.resolve({
      data: new TextEncoder().encode('name,sales\r\n"A\r\n1",20\r\n').buffer,
      response: new Response(),
    })) as never);
  let file: Blob | undefined;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    file = blob instanceof Blob ? blob : undefined;
    return "blob:test";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-download]")?.click();
  });
  act(() => {
    document.querySelector<HTMLButtonElement>("button[data-csv]")?.click();
  });
  await vi.waitFor(() => {
    expect(file).toBeDefined();
  });
  expect(await file?.text()).toBe(`name,sales,${NOT_HERE}\r\n"A\r\n1",20,\r\n`);
  expect(got).toHaveBeenCalledWith(
    "/api/v1/query-results/{id}.csv",
    expect.objectContaining({ params: { path: { id: "r1" } } }),
  );
});

it("asks the app again when a send from the page ends", async () => {
  const app = answered({ rows: { "A-1": { units: 3 } } });
  const { client } = await show({ app });
  await vi.waitFor(() => {
    expect(cells()).toContain("3");
  });
  const before = sentToApps(app).length;
  // Under the name of the person who is signed in where a test opens a page.
  client.setQueryData(actionSendQuery("send", "person:viewer").queryKey, {
    send_id: "send",
    status: "done",
    effect: "all",
    reason: null,
    requested_at: "2026-11-25T00:00:00Z",
    advice: null,
    started_at: null,
    finished_at: null,
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ActionSendStatus sendId="send" />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  await vi.waitFor(() => {
    expect(sentToApps(app).length).toBe(before + 1);
  });
  act(() => {
    root.unmount();
  });
});

it("sends the column the part is matched on, not the key the rows are read by", async () => {
  const app = answered({ rows: {} });
  await show({
    app,
    key: "shop.id",
    rows: [
      { "shop.id": "7", "shop.name": "B-2", sales: 20 },
      { "shop.id": "8", "shop.name": "A-1", sales: 10 },
    ],
  });
  await vi.waitFor(() => {
    expect(sentToApps(app)).toHaveLength(1);
  });
  expect(sentToApps(app)[0]?.[1]?.body).toBe(
    JSON.stringify({ contract: "trial-1", keys: ["A-1", "B-2"] }),
  );
});

it("says why a part is left out when its rows are tagged", async () => {
  const { token } = await show({
    app: answered({ rows: {} }),
    live: {
      live_left_out: [{ app: "purchasing", label: "Purchasing" }],
      live_tagged: ["purchasing.on_order"],
    },
  });
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  expect(said()).toContain(
    "Columns from Purchasing are left out: what names these rows is tagged.",
  );
  expect(said()).not.toContain("have access to it");
});

it("says so when what names its rows could not be checked", async () => {
  const { token } = await show({
    app: answered({ rows: {} }),
    live: {
      live_left_out: [{ app: "purchasing", label: "Purchasing" }],
      live_unchecked: ["purchasing.on_order"],
    },
  });
  expect(token).not.toHaveBeenCalledWith(TOKEN, expect.anything());
  expect(said()).toContain(
    "Columns from Purchasing are left out: what names these rows could not be checked.",
  );
  expect(said()).not.toContain("have access to it");
});

it("keeps no page answer for a reload while a check of it failed", () => {
  const keep = pageQuery("shop/orders").meta?.["keep"] as (
    page: unknown,
  ) => boolean;
  expect(keep({ live_unchecked: ["purchasing.on_order"] })).toBe(false);
  expect(keep({})).toBe(true);
});

it("asks again with the token it holds until it is about to end", async () => {
  const app = answered({ rows: { "A-1": { units: 3 } } });
  const { token } = await show({
    app,
    expires: Date.now() / 1000 + 60,
    // A part of its own: the token is held for the tests after this one too.
    live: {
      live_parts: { "purchasing.on_order": { ...PART, part: "held" } },
    },
  });
  await vi.waitFor(() => {
    expect(cells()).toContain("3");
  });
  const refresh = [...document.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-label") === "Refresh Purchasing",
  );
  act(() => {
    refresh?.click();
  });
  await vi.waitFor(() => {
    expect(sentToApps(app)).toHaveLength(2);
  });
  const signed = token.mock.calls as unknown as [string][];
  expect(signed.filter(([path]) => path === TOKEN)).toHaveLength(1);
});

it("asks once for rows that change again within a moment", async () => {
  const app = answered({ rows: {} });
  const { client } = await show({ app });
  await vi.waitFor(() => {
    expect(sentToApps(app)).toHaveLength(1);
  });
  const rows = (name: string) => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      (held) => held && { ...held, rows: [{ "shop.name": name, sales: 1 }] },
    );
  };
  // Only the delay's own clock is held still.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  try {
    act(() => {
      rows("B-1");
    });
    await pass(100);
    act(() => {
      rows("C-1");
    });
    await pass(200);
    expect(sentToApps(app)).toHaveLength(1);
    await pass(200);
    expect(sentToApps(app)).toHaveLength(2);
    expect(sentToApps(app)[1]?.[1]?.body).toBe(
      JSON.stringify({ contract: "trial-1", keys: ["C-1"] }),
    );
  } finally {
    vi.useRealTimers();
  }
});

const button = (name: string) =>
  [...(table()?.querySelectorAll("button") ?? [])].find(
    (each) =>
      each.textContent === name || each.getAttribute("aria-label") === name,
  );

it("sends one call for two quick presses, and keeps the focus on the button", async () => {
  let fail = true;
  const app = vi.fn<typeof fetch>(() =>
    fail
      ? Promise.resolve(Response.json([]))
      : new Promise<Response>(() => undefined),
  );
  const { token } = await show({
    app,
    live: {
      live_parts: { "purchasing.on_order": { ...PART, part: "twice" } },
    },
  });
  await vi.waitFor(() => {
    expect(said()).toContain("Purchasing isn't answering");
  });
  const again = button("Try again");
  again?.focus();
  fail = false;
  act(() => {
    again?.click();
    again?.click();
  });
  await settle();
  act(() => {
    again?.click();
  });
  await settle();
  expect(sentToApps(app)).toHaveLength(2);
  // Signed once for each call that left, and none for a press on a running one.
  const signed = token.mock.calls as unknown as [string][];
  expect(signed.filter(([path]) => path === TOKEN)).toHaveLength(2);
  expect(document.activeElement).toBe(again);
  expect(again?.getAttribute("aria-disabled")).toBe("true");
});

it("tries again only the part that did not answer", async () => {
  const app = vi.fn<typeof fetch>((url) =>
    Promise.resolve(
      Response.json(
        typeof url === "string" && url.endsWith("stock") ? [] : { rows: {} },
      ),
    ),
  );
  await show({
    app,
    live: {
      live_parts: {
        "purchasing.on_order": PART,
        "purchasing.stock": {
          ...PART,
          part: "stock",
          url: `${PART.origin}/metrics-book/provides/stock`,
          columns: { note: PART.columns.note },
        },
      },
    },
    inputs: {
      ...INPUTS,
      live: [
        { from: "purchasing.on_order", column: "units" },
        { from: "purchasing.stock", column: "note" },
      ],
    },
  });
  await vi.waitFor(() => {
    expect(said()).toContain("Purchasing isn't answering");
  });
  act(() => {
    button("Try again")?.click();
  });
  await vi.waitFor(() => {
    expect(sentToApps(app)).toHaveLength(3);
  });
  expect(sentToApps(app)[2]?.[0]).toBe(
    `${PART.origin}/metrics-book/provides/stock`,
  );
});

it("says what a missing permission leaves out where no row is drawn", async () => {
  await show({
    app: answered({ rows: {} }),
    live: { live_left_out: [{ app: "purchasing", label: "Purchasing" }] },
    rows: [],
  });
  expect(said()).toContain("What comes from Purchasing is left out here");
});

it("says some of an app is left out where the page shows the rest", async () => {
  await show({
    app: answered({ rows: {} }),
    inputs: {
      ...INPUTS,
      live: [...INPUTS.live, { from: "purchasing.costs", column: "cost" }],
    },
    live: {
      ...HELD,
      live_left_out: [{ app: "purchasing", label: "Purchasing" }],
    },
  });
  expect(said()).toContain("Some of what comes from Purchasing is left out");
});
