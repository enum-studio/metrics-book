// @vitest-environment jsdom
import { QueryClient, QueryObserver, hashKey } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyFreshWindow } from "../api/answer-cache";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { pageQuery, shellQuery } from "./data";
import { prefetchOnRest, REST_MS } from "./hover-prefetch";
import { pageReadQuery, takeReadAhead } from "./page-read";
import {
  forgetHovers,
  PREFETCH_HEADER,
  PREFETCH_HELD_MS,
  REPORT_AGAIN_MS,
} from "./prefetch";

type Asked = {
  method: string;
  path: string;
  mark: string | null;
  body: string;
};
const served = vi.hoisted(() => ({
  answer: undefined as ((request: Request) => Promise<Response>) | undefined,
  openedHere: true,
}));
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    openedHere: () => served.openedHere,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => {
        if (served.answer === undefined) throw new Error("no answer set");
        return served.answer(request);
      },
    }),
  };
});

const definition = (path: string) => ({
  path,
  title: path,
  filters: ["period"],
  parameter: null,
  sections: [],
});
const DONE = `${JSON.stringify({ done: true, queries: 0 })}\n`;

let asked: Asked[];
let aborted: string[];
/** How the api answers a marked data read; a test may hold or refuse it. */
let answerAhead: () => Promise<Response>;
let sayOpened: () => Response;
let client: QueryClient;
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  aborted = [];
  answerAhead = () => Promise.resolve(new Response(DONE));
  sayOpened = () => Response.json({ opened: true });
  served.openedHere = true;
  served.answer = async (request) => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const mark = request.headers.get(PREFETCH_HEADER);
    asked.push({
      method: request.method,
      path,
      mark,
      body: await request.text(),
    });
    request.signal.addEventListener("abort", () => aborted.push(path));
    if (path.endsWith("/opened")) return sayOpened();
    if (path.endsWith("/read"))
      return mark === null ? new Response(DONE) : answerAhead();
    return Response.json(definition(path.replace("/api/v1/pages/", "")));
  };
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  applyFreshWindow(client, 300);
  client.setQueryData(meQuery.queryKey, { kind: "person", id: "p1" } as never);
  client.setQueryData(viewingQuery.queryKey, null);
  client.setQueryData(shellQuery.queryKey, {
    groups: [],
    filters: [{ name: "period", kind: "period" }],
  } as never);
  document.body.innerHTML = `<a id="a" href="/pages/sales/a">A</a>
    <a id="b" href="/pages/sales/b?period=last_7_days"><span id="in-b">B</span></a>`;
  stop = prefetchOnRest(client);
});
afterEach(() => {
  stop();
  forgetHovers();
  client.clear();
  served.answer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const at = (id: string) => document.getElementById(id) as HTMLElement;
const pointer = (type: string, id: string, to?: string, kind = "mouse") => {
  const event = new MouseEvent(type, {
    bubbles: true,
    relatedTarget: to === undefined ? document.body : at(to),
  });
  Object.defineProperty(event, "pointerType", { value: kind });
  at(id).dispatchEvent(event);
};
const rest = (ms = REST_MS + 50) => vi.advanceTimersByTimeAsync(ms);
const click = (id: string, init: MouseEventInit = {}) => {
  const event = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  event.preventDefault();
  at(id).dispatchEvent(event);
};
const reads = () => asked.filter(({ path }) => path.endsWith("/read"));
const openings = () => asked.filter(({ path }) => path.endsWith("/opened"));

/** What the page does once it is open: its definition, its read, then the taking. */
async function open(path: string, filters: Record<string, string> = {}) {
  void client.query(pageQuery(path)).catch(() => undefined);
  await rest(0);
  const options = pageReadQuery(path, filters, null, "person:p1");
  const observer = new QueryObserver(client, options);
  const leave = observer.subscribe(() => undefined);
  takeReadAhead(client, options.queryKey);
  await rest(10);
  return { observer, leave, hash: hashKey(options.queryKey) };
}

it("reads a page's definition and data once the pointer rests, both marked, and counts nothing", async () => {
  pointer("pointerover", "a");
  await rest(REST_MS - 10);
  expect(asked).toEqual([]);
  await rest();
  expect(asked.map(({ path }) => path)).toEqual([
    "/api/v1/pages/sales/a",
    "/api/v1/pages/sales/a/read",
  ]);
  const marks = asked.map(({ mark }) => mark);
  expect(marks.every((mark) => mark !== null)).toBe(true);
  expect(new Set(marks).size).toBe(2);
  await rest(PREFETCH_HELD_MS * 2);
  expect(openings()).toEqual([]);
});

it("reads no data for an entity page with no entity chosen, and does for one entity", async () => {
  const entity = { name: "product", dimension: "products.sku" };
  const { answer } = served;
  served.answer = async (request) => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const response = await answer?.(request);
    if (response === undefined) throw new Error("no answer set");
    if (path.endsWith("/read")) return response;
    const value = path.slice(path.lastIndexOf("/") + 1);
    return Response.json({
      ...((await response.json()) as object),
      parameter: { ...entity, value },
    });
  };
  at("a").setAttribute("href", "/pages/products/[product]");
  at("b").setAttribute("href", "/pages/products/sku-1");
  pointer("pointerover", "a");
  await rest();
  expect(asked.map(({ path }) => path)).toEqual([
    "/api/v1/pages/products/[product]",
  ]);
  pointer("pointerout", "a", "b");
  pointer("pointerover", "b");
  await rest();
  expect(reads().map(({ path }) => path)).toEqual([
    "/api/v1/pages/products/sku-1/read",
  ]);
});

it("reads no data for a page whose needed filter nothing fills, and does once the link names it", async () => {
  const customer = {
    name: "customer",
    kind: "dimension",
    dimension: "orders.customer",
    needed: "one",
  };
  const { answer } = served;
  served.answer = async (request) => {
    const response = await answer?.(request);
    if (response === undefined) throw new Error("no answer set");
    if (request.url.endsWith("/read")) return response;
    return Response.json({
      ...((await response.json()) as object),
      filters: ["customer"],
      filter_definitions: [customer],
    });
  };
  pointer("pointerover", "a");
  await rest();
  expect(asked.map(({ path }) => path)).toEqual(["/api/v1/pages/sales/a"]);
  at("b").setAttribute("href", "/pages/sales/b?customer=Acme");
  pointer("pointerout", "a", "b");
  pointer("pointerover", "b");
  await rest();
  expect(reads().map(({ path }) => path)).toEqual([
    "/api/v1/pages/sales/b/read",
  ]);
});

it("asks for nothing when the pointer only crosses a link, or a finger touches it", async () => {
  pointer("pointerover", "a");
  await rest(REST_MS / 2);
  pointer("pointerout", "a");
  pointer("pointerover", "b", undefined, "touch");
  await rest(1000);
  expect(asked).toEqual([]);
});

it("stops the read when the pointer leaves without a click", async () => {
  answerAhead = () => new Promise(() => undefined);
  pointer("pointerover", "a");
  await rest();
  expect(reads()).toHaveLength(1);
  pointer("pointerout", "a");
  await rest(10);
  expect(aborted).toEqual(["/api/v1/pages/sales/a/read"]);
  expect(client.isFetching()).toBe(0);
});

it("keeps reading while the pointer moves inside one link", async () => {
  answerAhead = () => new Promise(() => undefined);
  pointer("pointerover", "b");
  await rest();
  pointer("pointerout", "b", "in-b");
  pointer("pointerover", "in-b");
  await rest();
  expect(aborted).toEqual([]);
  expect(reads()).toHaveLength(1);
});

it("has at most one read ahead at a time", async () => {
  answerAhead = () => new Promise(() => undefined);
  pointer("pointerover", "a");
  await rest();
  pointer("pointerout", "a", "b");
  pointer("pointerover", "b");
  await rest();
  expect(reads()).toHaveLength(2);
  expect(aborted).toEqual(["/api/v1/pages/sales/a/read"]);
  expect(client.isFetching()).toBe(1);
});

it("joins a read in flight on a click and says so at once, so it stops waiting behind others", async () => {
  let land: (answer: Response) => void = () => undefined;
  answerAhead = () => new Promise((resolve) => (land = resolve));
  pointer("pointerover", "b");
  await rest();
  click("b");
  pointer("pointerout", "b");
  const { observer } = await open("sales/b", { period: "last_7_days" });
  expect(aborted).toEqual([]);
  expect(openings()).toHaveLength(1);
  land(new Response(DONE));
  await rest(10);
  expect(observer.getCurrentResult().data?.phase).toBe("done");
  expect(reads()).toHaveLength(1);
  expect(openings()).toHaveLength(1);
  expect(JSON.parse(openings()[0]?.body ?? "")).toEqual({
    prefetch: reads()[0]?.mark,
    filters: { period: "last_7_days" },
  });
});

it("says it once more when the read lands, if the api did not know the read yet", async () => {
  let land: (answer: Response) => void = () => undefined;
  answerAhead = () => new Promise((resolve) => (land = resolve));
  sayOpened = () => Response.json({ opened: false });
  pointer("pointerover", "a");
  await rest();
  click("a");
  await open("sales/a");
  expect(openings()).toHaveLength(1);
  land(new Response(DONE));
  await rest(10);
  expect(openings()).toHaveLength(2);
  await rest(1000);
  expect(openings()).toHaveLength(2);
});

it("says it once more soon when the call is lost, and no oftener", async () => {
  let land: (answer: Response) => void = () => undefined;
  answerAhead = () => new Promise((resolve) => (land = resolve));
  sayOpened = () => new Response(null, { status: 502 });
  pointer("pointerover", "a");
  await rest();
  click("a");
  const { observer } = await open("sales/a");
  expect(openings()).toHaveLength(1);
  sayOpened = () => Response.json({ opened: true });
  await rest(REPORT_AGAIN_MS + 10);
  expect(openings()).toHaveLength(2);
  land(new Response(DONE));
  await rest(1000);
  expect(openings()).toHaveLength(2);
  expect(observer.getCurrentResult().data?.phase).toBe("done");
});

it("shows a finished read without a second one, even in a project that keeps no answer", async () => {
  applyFreshWindow(client, 0);
  pointer("pointerover", "a");
  await rest();
  click("a");
  const { observer } = await open("sales/a");
  expect(observer.getCurrentResult().data?.phase).toBe("done");
  expect(reads()).toHaveLength(1);
});

it("reads for itself, with no error shown, when the api had no room for the read ahead", async () => {
  let refuse: (answer: Response) => void = () => undefined;
  answerAhead = () => new Promise((resolve) => (refuse = resolve));
  pointer("pointerover", "a");
  await rest();
  click("a");
  const { observer } = await open("sales/a");
  refuse(new Response(null, { status: 204 }));
  await rest(10);
  expect(observer.getCurrentResult().status).toBe("success");
  expect(reads().map(({ mark }) => mark !== null)).toEqual([true, false]);
  // It was reported while in flight; the page's own read counts itself.
  expect(openings()).toHaveLength(1);
});

it("leaves no trace of a refused read nobody clicked", async () => {
  answerAhead = () => Promise.resolve(new Response(null, { status: 204 }));
  pointer("pointerover", "a");
  await rest();
  expect(reads()).toHaveLength(1);
  expect(client.getQueriesData({ queryKey: ["pages", "read"] })).toEqual([]);
});

it("drops a read made for other filters than the page opens with", async () => {
  answerAhead = () => new Promise(() => undefined);
  pointer("pointerover", "a");
  await rest();
  click("a");
  await open("sales/a", { period: "last_30_days" });
  expect(aborted).toEqual(["/api/v1/pages/sales/a/read"]);
  expect(reads().at(-1)?.mark).toBeNull();
  expect(openings()).toEqual([]);
});

it("reads ahead the steps a link names for its page's trends", async () => {
  at("a").setAttribute("href", "/pages/sales/a?trend.net_sales.grain=week");
  pointer("pointerover", "a");
  await rest();
  expect(reads()).toHaveLength(1);
  click("a");
  await open("sales/a", { "trend.net_sales.grain": "week" });
  // The page took the read ahead: it asked for nothing itself.
  expect(reads()).toHaveLength(1);
});

it("gives way to a page's own read", async () => {
  answerAhead = () => new Promise(() => undefined);
  pointer("pointerover", "a");
  await rest();
  await open("sales/c");
  expect(aborted).toEqual(["/api/v1/pages/sales/a/read"]);
});

it("waits until the tab asks for nothing", async () => {
  let land: (value: string) => void = () => undefined;
  void client.query({
    queryKey: ["busy"],
    queryFn: () => new Promise<string>((resolve) => (land = resolve)),
  });
  pointer("pointerover", "a");
  await rest(1000);
  expect(asked).toEqual([]);
  land("done");
  await rest(300);
  expect(reads()).toHaveLength(1);
});

it("reads nothing ahead in a document another site opened", async () => {
  served.openedHere = false;
  pointer("pointerover", "a");
  await rest(1000);
  expect(asked).toEqual([]);
});

it("reads nothing ahead on save-data, in a view as someone else, or for a visitor", async () => {
  vi.stubGlobal("navigator", { connection: { saveData: true } });
  pointer("pointerover", "a");
  await rest();
  pointer("pointerout", "a");
  vi.unstubAllGlobals();
  client.setQueryData(viewingQuery.queryKey, "ended");
  pointer("pointerover", "a");
  await rest();
  pointer("pointerout", "a");
  client.setQueryData(viewingQuery.queryKey, null);
  client.setQueryData(meQuery.queryKey, { kind: "anonymous" } as never);
  pointer("pointerover", "a");
  await rest();
  expect(asked).toEqual([]);
});

it("loads an unclicked page again once the hover is forgotten", async () => {
  pointer("pointerover", "a");
  await rest();
  pointer("pointerout", "a");
  await rest(PREFETCH_HELD_MS + 10);
  asked.length = 0;
  await open("sales/a");
  expect(asked.map(({ mark }) => mark)).toEqual([null, null]);
  expect(openings()).toEqual([]);
});
