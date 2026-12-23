import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import bootSource from "../boot.ts?raw";
import { forgetKept, KEPT_KEY } from "../api/kept-answers";
import { OPENED_HERE_HEADER } from "../api/client";
import {
  EARLIER_READS_KEY,
  EARLY_READ_GLOBAL,
  EARLY_READ_FOR_MS,
  EARLY_READS_KEY,
  keptMarker,
  recordEarlyRead,
  rememberEarlyReads,
  sharedNow,
  takeEarlyRead,
} from "./early-read";
import { pageReadQuery } from "./page-read";
import { SHARED_CLEARED_KEY, SHARED_FILTERS_KEY } from "./shared-filters";
import {
  forgetInlineDefinition,
  PAGE_INLINE_ID,
  takeInlineDefinition,
} from "./page-inline";
import { pageReadRequest } from "@metrics-book/charts/page-queries";

const posted = vi.hoisted(() => ({
  bodies: [] as string[],
  answer: undefined as Promise<Response> | undefined,
}));
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://localhost:3000",
      fetch: async (request) => {
        posted.bodies.push(await request.text());
        return posted.answer ?? stream();
      },
    }),
  };
});

const PATH = "sales/overview";
const URL_OF_READ = "/api/v1/pages/sales%2Foverview/read";
const VIEWER = "person:p-1";
const READ_BODY = JSON.stringify({
  inline_complete: true,
  defer_kpi_comparison_series: true,
  filters: { period: "last_30_days" },
});

const stream = () =>
  new Response(
    [
      JSON.stringify({
        block: "0.0",
        part: "table",
        answer: {
          columns: [
            {
              name: "value",
              adhoc: true,
              fieldName: "value",
              isMeasure: true,
              label: "value",
            },
          ],
          result: { fields: ["value"], records: [[1]] },
          result_id: "result-1",
          next_cursor: null,
          has_more: false,
          total_rows: 1,
        },
      }),
      JSON.stringify({ done: true, queries: 1 }),
    ].join("\n"),
    { headers: { "content-type": "application/x-ndjson" } },
  );

const FILTERS = { period: "last_30_days" };
const record = (
  filters: Record<string, string> = FILTERS,
  where?: { pathname: string; search: string },
  now?: number,
) => {
  recordEarlyRead(
    { path: PATH, body: READ_BODY, filters, shared: sharedNow() },
    localStorage,
    where,
    now,
  );
};

async function boot() {
  vi.resetModules();
  await import("../boot");
  const early: unknown = Reflect.get(globalThis, EARLY_READ_GLOBAL);
  return early as
    { url: string; body: string; controller: AbortController } | undefined;
}

beforeEach(() => {
  // The person opened this document: the api marked it.
  document.documentElement.setAttribute("data-opened-here", "");
  window.history.replaceState(null, "", `/pages/${PATH}?period=last_30_days`);
  posted.bodies.length = 0;
  posted.answer = undefined;
});
afterEach(() => {
  document.documentElement.removeAttribute("data-opened-here");
  rememberEarlyReads();
  Reflect.deleteProperty(globalThis, EARLY_READ_GLOBAL);
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  document.getElementById(PAGE_INLINE_ID)?.remove();
  forgetInlineDefinition();
});

it("names the storage the boot script reads as the app writes it", () => {
  for (const key of [
    EARLY_READS_KEY,
    EARLIER_READS_KEY,
    EARLY_READ_GLOBAL,
    SHARED_FILTERS_KEY,
    SHARED_CLEARED_KEY,
    KEPT_KEY,
    PAGE_INLINE_ID,
  ])
    expect(bootSource).toContain(`"${key}"`);
});

it("starts the read sent last time at this address, and the page takes it without asking again", async () => {
  const fetches: Request[] = [];
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    fetches.push(new Request(new URL(input, location.origin), init));
    return Promise.resolve(stream());
  });
  record();
  const early = await boot();
  expect(early).toMatchObject({ url: URL_OF_READ, body: READ_BODY });
  expect(fetches).toHaveLength(1);
  expect(fetches[0]?.method).toBe("POST");
  expect(await fetches[0]?.text()).toBe(READ_BODY);
  const client = new QueryClient();
  const snapshot = await client.query(
    pageReadQuery(PATH, { period: "last_30_days" }, null, VIEWER),
  );
  expect(snapshot.phase).toBe("done");
  expect(snapshot.parts.size).toBe(1);
  // The api client sent nothing: the page took the early read.
  expect(posted.bodies).toEqual([]);
  expect(Reflect.get(globalThis, EARLY_READ_GLOBAL)).toBeUndefined();
});

it.each([true, false])(
  "sends the early read with the opened-here header only from a document the api marked (%s)",
  async (marked) => {
    expect(bootSource).toContain(`"${OPENED_HERE_HEADER}"`);
    const fetches: Request[] = [];
    vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
      fetches.push(new Request(new URL(input, location.origin), init));
      return Promise.resolve(stream());
    });
    document.documentElement.toggleAttribute("data-opened-here", marked);
    try {
      record();
      await boot();
      expect(fetches[0]?.headers.get(OPENED_HERE_HEADER)).toBe(
        marked ? "1" : null,
      );
    } finally {
      document.documentElement.removeAttribute("data-opened-here");
    }
  },
);

it("cancels an early read the page does not ask for, and reads its own", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(stream()));
  record();
  const early = await boot();
  const client = new QueryClient();
  await client.query(
    pageReadQuery(PATH, { period: "last_7_days" }, null, VIEWER),
  );
  expect(early?.controller.signal.aborted).toBe(true);
  expect(posted.bodies).toEqual([
    JSON.stringify({
      inline_complete: true,
      defer_kpi_comparison_series: true,
      filters: { period: "last_7_days" },
    }),
  ]);
});

it("records the body the page sends, so the next load of the address can replay it exactly", async () => {
  const client = new QueryClient();
  await client.query(
    pageReadQuery(PATH, { period: "last_30_days" }, null, VIEWER),
  );
  expect(posted.bodies).toEqual([READ_BODY]);
  const records: unknown = JSON.parse(
    localStorage.getItem(EARLY_READS_KEY) ?? "null",
  );
  expect(records).toEqual({
    [`/pages/${PATH}?period=last_30_days`]: {
      body: READ_BODY,
      shared: null,
      kept: keptMarker(PATH),
      at: expect.any(Number) as number,
    },
  });
});

it("records nothing from a document another site opened", async () => {
  document.documentElement.removeAttribute("data-opened-here");
  const client = new QueryClient();
  await client.query(
    pageReadQuery(PATH, { period: "last_30_days" }, null, VIEWER),
  );
  expect(posted.bodies).toEqual([READ_BODY]);
  expect(localStorage.getItem(EARLY_READS_KEY)).toBeNull();
});

it("keeps nothing of the shared filters' text with a record, and starts the read while they stand", async () => {
  const fetches = vi.fn(() => Promise.resolve(stream()));
  vi.stubGlobal("fetch", fetches);
  // A filter another page has: this page's address and body never name it.
  const held = JSON.stringify({
    person: VIEWER,
    values: { store: ["Nordlys"] },
  });
  localStorage.setItem(SHARED_FILTERS_KEY, held);
  const client = new QueryClient();
  await client.query(
    pageReadQuery(PATH, { period: "last_30_days" }, null, VIEWER),
  );
  const records = localStorage.getItem(EARLY_READS_KEY) ?? "";
  expect(records).toContain(PATH);
  for (const text of [VIEWER, "store", "Nordlys"])
    expect(records).not.toContain(text);
  expect(await boot()).toMatchObject({ url: URL_OF_READ, body: READ_BODY });
  expect(fetches).toHaveBeenCalledTimes(1);
});

it.each([`/pages/${PATH}`, "/", "/catalog"])(
  "removes at %s the records kept before, which held the shared filters' text",
  async (address) => {
    vi.stubGlobal("fetch", () => Promise.resolve(stream()));
    window.history.replaceState(null, "", address);
    localStorage.setItem(
      EARLIER_READS_KEY,
      JSON.stringify({
        [`/pages/${PATH}`]: {
          body: "{}",
          shared: JSON.stringify({ person: "person:p-2", values: {} }),
          kept: keptMarker(PATH),
          at: Date.now(),
        },
      }),
    );
    await boot();
    expect(localStorage.getItem(EARLIER_READS_KEY)).toBeNull();
  },
);

it.each([
  [
    "another address",
    () => {
      window.history.replaceState(null, "", `/pages/${PATH}`);
    },
  ],
  [
    "changed shared filters",
    () => {
      localStorage.setItem(SHARED_FILTERS_KEY, '{"p-1":{}}');
    },
  ],
  [
    "shared filters the tab alone holds",
    () => {
      localStorage.setItem(SHARED_CLEARED_KEY, "now");
      sessionStorage.setItem(SHARED_CLEARED_KEY, "now");
      sessionStorage.setItem(SHARED_FILTERS_KEY, '{"p-1":{}}');
    },
  ],
  [
    "a kept answer for the page",
    () => {
      sessionStorage.setItem(
        KEPT_KEY,
        JSON.stringify({ queries: [{ queryKey: ["pages", "read", PATH] }] }),
      );
    },
  ],
  [
    "no stored records",
    () => {
      localStorage.removeItem(EARLY_READS_KEY);
    },
  ],
  [
    "unreadable records",
    () => {
      localStorage.setItem(EARLY_READS_KEY, "{");
    },
  ],
])("starts nothing early for %s", async (_, change) => {
  const fetches = vi.fn();
  vi.stubGlobal("fetch", fetches);
  record();
  change();
  expect(await boot()).toBeUndefined();
  expect(fetches).not.toHaveBeenCalled();
});

it("records a page's read only at its own address, keeps the latest fifty, and forgets them with the kept answers", () => {
  recordEarlyRead({
    path: "other/page",
    body: "{}",
    filters: {},
    shared: null,
  });
  expect(localStorage.getItem(EARLY_READS_KEY)).toBeNull();
  for (let index = 0; index < 60; index++)
    record({}, { pathname: `/pages/${PATH}`, search: `?n=${String(index)}` });
  const addresses = Object.keys(
    JSON.parse(localStorage.getItem(EARLY_READS_KEY) ?? "{}") as object,
  );
  expect(addresses).toHaveLength(50);
  expect(addresses.at(-1)).toBe(`/pages/${PATH}?n=59`);
  // A tab from before the upgrade may have written its records again.
  localStorage.setItem(EARLIER_READS_KEY, "{}");
  forgetKept();
  expect(localStorage.getItem(EARLY_READS_KEY)).toBeNull();
  expect(localStorage.getItem(EARLIER_READS_KEY)).toBeNull();
  // A read still landing after the tab left its account records nothing.
  record();
  expect(localStorage.getItem(EARLY_READS_KEY)).toBeNull();
});

it("never records a body holding a filter value its address does not, as a stored shared filter fills in", () => {
  record({ period: "last_30_days", market: "DK" });
  expect(localStorage.getItem(EARLY_READS_KEY)).toBeNull();
  record({ period: "last_7_days" });
  expect(localStorage.getItem(EARLY_READS_KEY)).toBeNull();
  record(
    { market: "DK" },
    { pathname: `/pages/${PATH}`, search: "?market=%5B%22DK%22%5D" },
  );
  expect(localStorage.getItem(EARLY_READS_KEY)).toBeNull();
  record({ period: "last_30_days" });
  expect(localStorage.getItem(EARLY_READS_KEY)).not.toBeNull();
});

it("sends only the open page's read, whatever the stored record names", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", (input: string) => {
    urls.push(input);
    return Promise.resolve(stream());
  });
  localStorage.setItem(
    EARLY_READS_KEY,
    JSON.stringify({
      [`/pages/${PATH}?period=last_30_days`]: {
        url: "/api/v1/admin/access",
        body: READ_BODY,
        shared: null,
        kept: keptMarker(PATH),
        at: Date.now(),
      },
    }),
  );
  await boot();
  expect(urls).toEqual([URL_OF_READ]);
});

it("does not replay a record older than its week", async () => {
  const fetches = vi.fn();
  vi.stubGlobal("fetch", fetches);
  record(FILTERS, undefined, Date.now() - EARLY_READ_FOR_MS - 1);
  expect(await boot()).toBeUndefined();
  expect(fetches).not.toHaveBeenCalled();
});

it("gives the early read out once", () => {
  const controller = new AbortController();
  Reflect.set(globalThis, EARLY_READ_GLOBAL, {
    url: URL_OF_READ,
    body: READ_BODY,
    response: Promise.resolve(stream()),
    controller,
  });
  expect(takeEarlyRead(URL_OF_READ, READ_BODY)).toBeDefined();
  expect(takeEarlyRead(URL_OF_READ, READ_BODY)).toBeUndefined();
  expect(controller.signal.aborted).toBe(false);
});

it("records the read as it is sent, before a slow answer arrives", async () => {
  posted.answer = new Promise<Response>(() => undefined);
  const client = new QueryClient();
  void client.query(
    pageReadQuery(PATH, { period: "last_30_days" }, null, VIEWER),
  );
  await vi.waitFor(() => {
    expect(posted.bodies).toHaveLength(1);
  });
  expect(
    Object.keys(
      JSON.parse(localStorage.getItem(EARLY_READS_KEY) ?? "{}") as object,
    ),
  ).toEqual([`/pages/${PATH}?period=last_30_days`]);
  await client.cancelQueries();
});

/** The definition and read body a person's HTML carries (apps/api/src/spa/page-inline.ts). */
const FIRST_BODY = pageReadRequest({
  viewer: VIEWER,
  interactive: true,
  filters: {},
  parameter: null,
});
function carry(inline: Record<string, unknown> = {}) {
  const block = document.createElement("script");
  block.type = "application/json";
  block.id = PAGE_INLINE_ID;
  block.textContent = JSON.stringify({
    path: PATH,
    status: 200,
    answer: { filters: ["period"] },
    read: FIRST_BODY,
    ...inline,
  });
  document.body.append(block);
}

it("sends the read the HTML carries on a first visit, and the page takes it without asking again", async () => {
  window.history.replaceState(null, "", `/pages/${PATH}`);
  const fetches: Request[] = [];
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    fetches.push(new Request(new URL(input, location.origin), init));
    return Promise.resolve(stream());
  });
  carry();
  expect(await boot()).toMatchObject({ url: URL_OF_READ, body: FIRST_BODY });
  expect(fetches).toHaveLength(1);
  const client = new QueryClient();
  const snapshot = await client.query(pageReadQuery(PATH, {}, null, VIEWER));
  expect(snapshot.phase).toBe("done");
  expect(posted.bodies).toEqual([]);
});

it("sends the carried read even when the app took the definition first", async () => {
  window.history.replaceState(null, "", `/pages/${PATH}`);
  vi.stubGlobal("fetch", () => Promise.resolve(stream()));
  carry();
  // The async app can reach the block before the boot script does.
  expect(await takeInlineDefinition(PATH)).toEqual({
    answer: { filters: ["period"] },
  });
  expect(await boot()).toMatchObject({ url: URL_OF_READ, body: FIRST_BODY });
});

it.each([
  [
    "an address with a query",
    () => {
      window.history.replaceState(
        null,
        "",
        `/pages/${PATH}?period=last_7_days`,
      );
    },
  ],
  [
    "a kept answer for the page",
    () => {
      sessionStorage.setItem(
        KEPT_KEY,
        JSON.stringify({ queries: [{ queryKey: ["pages", "read", PATH] }] }),
      );
    },
  ],
  [
    "a stored shared value of one of the page's filters",
    () => {
      localStorage.setItem(
        SHARED_FILTERS_KEY,
        JSON.stringify({ person: "p-1", values: { period: "last_7_days" } }),
      );
    },
  ],
  [
    "a block of another page",
    () => {
      document.getElementById(PAGE_INLINE_ID)?.remove();
      carry({ path: "other/page" });
    },
  ],
  [
    "a block with no read",
    () => {
      document.getElementById(PAGE_INLINE_ID)?.remove();
      carry({ read: undefined, status: 404 });
    },
  ],
  [
    "a block inside what the app drew",
    () => {
      const block = document.getElementById(PAGE_INLINE_ID);
      const drawn = document.createElement("div");
      document.getElementById(PAGE_INLINE_ID)?.remove();
      if (block !== null) drawn.append(block);
      document.body.append(drawn);
      onTestFinished(() => {
        drawn.remove();
      });
    },
  ],
  [
    "an unreadable block",
    () => {
      const block = document.getElementById(PAGE_INLINE_ID);
      if (block !== null) block.textContent = "{";
    },
  ],
])("sends no carried read for %s", async (_, change) => {
  window.history.replaceState(null, "", `/pages/${PATH}`);
  const fetches = vi.fn();
  vi.stubGlobal("fetch", fetches);
  carry();
  change();
  expect(await boot()).toBeUndefined();
  expect(fetches).not.toHaveBeenCalled();
});

it("sends the carried read when a shared value names none of the page's filters", async () => {
  window.history.replaceState(null, "", `/pages/${PATH}`);
  vi.stubGlobal("fetch", () => Promise.resolve(stream()));
  localStorage.setItem(
    SHARED_FILTERS_KEY,
    JSON.stringify({ person: "p-1", values: { market: "DK" } }),
  );
  carry();
  expect(await boot()).toMatchObject({ body: FIRST_BODY });
});

it.each([
  ["holds none", ""],
  [
    "holds its own",
    JSON.stringify({ person: "p-1", values: { market: "DK" } }),
  ],
])(
  "sends the carried read in a tab that %s, whatever another tab chose last",
  async (_, held) => {
    window.history.replaceState(null, "", `/pages/${PATH}`);
    vi.stubGlobal("fetch", () => Promise.resolve(stream()));
    localStorage.setItem(
      SHARED_FILTERS_KEY,
      JSON.stringify({ person: "p-1", values: { period: "last_7_days" } }),
    );
    localStorage.setItem(SHARED_CLEARED_KEY, "now");
    sessionStorage.setItem(SHARED_CLEARED_KEY, "now");
    sessionStorage.setItem(SHARED_FILTERS_KEY, held);
    carry();
    expect(await boot()).toMatchObject({ body: FIRST_BODY });
  },
);

it.each([
  ["before they were cleared in another", "now", "later"],
  ["with nothing left to say when they were cleared", null, null],
  ["where the last clearing found no room", "now", null],
])("reads no filters a tab held %s, as the app does", async (_, held, last) => {
  window.history.replaceState(null, "", `/pages/${PATH}`);
  vi.stubGlobal("fetch", () => Promise.resolve(stream()));
  sessionStorage.setItem(
    SHARED_FILTERS_KEY,
    JSON.stringify({ person: "p-1", values: { period: "last_7_days" } }),
  );
  if (held !== null) sessionStorage.setItem(SHARED_CLEARED_KEY, held);
  if (last !== null) localStorage.setItem(SHARED_CLEARED_KEY, last);
  expect(sharedNow()).toBeNull();
  carry();
  expect(await boot()).toMatchObject({ body: FIRST_BODY });
});
