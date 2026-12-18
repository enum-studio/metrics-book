import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery } from "../pages/data";
import { api } from "./client";
import { EARLY_READS_KEY } from "../pages/early-read";
import { shellQueryKey } from "../pages/shell-key";
import { cacheQuery, VERSION_EVERY_MS, VERSION_RETRY_MS } from "./answer-cache";
import {
  GENERATION_HEADER,
  MISSING_PAGE_REFRESH_MS,
  pageOfCall,
  refreshStaleMenu,
} from "./stale-menu";

const answers = vi.hoisted(() => ({ status: 404 }));
vi.mock("./client", async (importOriginal) => {
  const original = await importOriginal<typeof import("./client")>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://localhost:3000",
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "page_not_found",
              message: "No such page.",
            }),
            {
              status: answers.status,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
    }),
  };
});

afterEach(() => {
  localStorage.clear();
});

it.each([
  ["/api/v1/pages/members%2Fbase", "members/base"],
  ["/api/v1/pages/members/base", "members/base"],
  ["/api/v1/pages/members/base/read", "members/base"],
  ["/api/v1/pages/partners/%5Bpartner%5D/read?x=1", "partners/[partner]"],
])("names the page of %s", (url, page) => {
  expect(pageOfCall(`http://localhost${url}`)).toBe(page);
});

it.each(["/api/v1/shell", "/api/v1/me", "/api/v1/pages", "/api/v1/pages/"])(
  "names no page for %s",
  (url) => {
    expect(pageOfCall(`http://localhost${url}`)).toBeNull();
  },
);

/** A tab whose sidebar holds a menu read before the page was removed. */
function tab() {
  const reads = { shell: 0, version: 0 };
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 300_000, retry: false } },
  });
  const shell = new QueryObserver(client, {
    queryKey: shellQueryKey,
    // As the app's own: it never goes stale by itself.
    staleTime: Infinity,
    queryFn: () => {
      reads.shell += 1;
      return Promise.resolve({ groups: [], read: reads.shell });
    },
  });
  const version = new QueryObserver(client, {
    queryKey: cacheQuery.queryKey,
    queryFn: () => {
      reads.version += 1;
      return Promise.resolve({ version: `v${String(reads.version)}` });
    },
  });
  const stops = [
    shell.subscribe(() => undefined),
    version.subscribe(() => undefined),
  ];
  return {
    client,
    reads,
    stop: () => {
      for (const stop of stops) stop();
    },
  };
}

const answered = (status: number, path: string) => ({
  request: new Request(`http://localhost/api/v1/pages/${path}/read`, {
    method: "POST",
  }),
  response: new Response("{}", { status }),
});

/** What the app's client does with an answer, as the middleware sees it. */
async function receive(
  middleware: ReturnType<typeof refreshStaleMenu>,
  answer: { request: Request; response: Response },
) {
  await middleware.onResponse?.({
    ...answer,
    schemaPath: "",
    params: {},
    id: "",
    options: {},
  } as never);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

it("reads the menu and the version again at once when a page is not found", async () => {
  const { client, reads, stop } = tab();
  await settle();
  expect(reads).toEqual({ shell: 1, version: 1 });
  const middleware = refreshStaleMenu(client);
  await receive(middleware, answered(404, "members/base"));
  await settle();
  expect(reads).toEqual({ shell: 2, version: 2 });
  stop();
});

it("leaves the menu alone for any other answer", async () => {
  const { client, reads, stop } = tab();
  await settle();
  const middleware = refreshStaleMenu(client);
  await receive(middleware, answered(200, "members/base"));
  await receive(middleware, answered(403, "members/base"));
  await receive(middleware, {
    request: new Request("http://localhost/api/v1/records/note/x"),
    response: new Response("{}", { status: 404 }),
  });
  await settle();
  expect(reads).toEqual({ shell: 1, version: 1 });
  stop();
});

it("asks once for a burst of misses, and again after the window", async () => {
  const { client, reads, stop } = tab();
  await settle();
  let now = 1_000_000;
  const middleware = refreshStaleMenu(client, () => now);
  for (const path of ["a", "b", "c"])
    await receive(middleware, answered(404, path));
  await settle();
  expect(reads.shell).toBe(2);
  now += MISSING_PAGE_REFRESH_MS;
  await receive(middleware, answered(404, "a"));
  await settle();
  expect(reads.shell).toBe(3);
  stop();
});

it("forgets the early read recorded for the page that is gone", async () => {
  localStorage.setItem(
    EARLY_READS_KEY,
    JSON.stringify({
      "/pages/members/base?period=last_30_days": { body: "{}" },
      "/pages/members/base": { body: "{}" },
      "/pages/sales/overview": { body: "{}" },
    }),
  );
  const middleware = refreshStaleMenu(new QueryClient());
  await receive(middleware, answered(404, "members/base"));
  expect(
    Object.keys(
      JSON.parse(localStorage.getItem(EARLY_READS_KEY) ?? "{}") as object,
    ),
  ).toEqual(["/pages/sales/overview"]);
});

it("asks for the version sooner after it could not be read, as in a deploy", () => {
  const interval = cacheQuery.refetchInterval;
  if (typeof interval !== "function") throw new Error("a function");
  const asked = (status: "error" | "success") =>
    interval({ state: { status } } as never);
  expect(asked("success")).toBe(VERSION_EVERY_MS);
  expect(asked("error")).toBe(VERSION_RETRY_MS);
  expect(VERSION_RETRY_MS).toBeLessThan(VERSION_EVERY_MS);
});

it("through the app's own client: opening a removed page reads the menu again", async () => {
  const { client, reads, stop } = tab();
  await settle();
  const middleware = refreshStaleMenu(client);
  api.use(middleware);
  try {
    await expect(
      client.query({ ...pageQuery("members/base"), staleTime: 0 }),
    ).rejects.toMatchObject({ status: 404 });
    await settle();
    expect(reads).toEqual({ shell: 2, version: 2 });
  } finally {
    api.eject(middleware);
    stop();
  }
});

const generation = (value: string, status = 200) => ({
  request: new Request("http://localhost/api/v1/me"),
  response: new Response("{}", {
    status,
    headers: { [GENERATION_HEADER]: value },
  }),
});

it("holds the first generation it sees and reads nothing again for it", async () => {
  const { client, reads, stop } = tab();
  await settle();
  const middleware = refreshStaleMenu(client);
  await receive(middleware, generation("g1"));
  await receive(middleware, generation("g1"));
  await receive(middleware, answered(200, "members/base"));
  await settle();
  expect(reads).toEqual({ shell: 1, version: 1 });
  stop();
});

it("reads the menu, the version and every answer again at the first answer of a new generation", async () => {
  const { client, reads, stop } = tab();
  const answer = { reads: 0 };
  const observer = new QueryObserver(client, {
    queryKey: ["pages", "page", "sales/overview"],
    queryFn: () => {
      answer.reads += 1;
      return Promise.resolve({ path: "sales/overview" });
    },
  });
  const stopAnswer = observer.subscribe(() => undefined);
  await settle();
  const middleware = refreshStaleMenu(client);
  await receive(middleware, generation("g1"));
  // The first request a stale tab makes after a deploy is a refusal: it counts.
  await receive(middleware, generation("g2", 401));
  await settle();
  expect(reads).toEqual({ shell: 2, version: 2 });
  expect(answer.reads).toBe(2);
  // The same generation again, and the refetched menu's own answer, ask nothing.
  await receive(middleware, generation("g2"));
  await settle();
  expect(reads).toEqual({ shell: 2, version: 2 });
  stopAnswer();
  stop();
});

it("ignores an answer with no generation, as another origin's has none", async () => {
  const { client, reads, stop } = tab();
  await settle();
  const middleware = refreshStaleMenu(client);
  await receive(middleware, generation("g1"));
  await receive(middleware, answered(200, "members/base"));
  await settle();
  expect(reads).toEqual({ shell: 1, version: 1 });
  stop();
});

it("does not read again when two api processes answer in turn", async () => {
  const client = new QueryClient();
  const middleware = refreshStaleMenu(client, () => 0);
  const refetch = vi.spyOn(client, "invalidateQueries");
  await receive(middleware, generation("g1"));
  await receive(middleware, generation("g2"));
  const afterNew = refetch.mock.calls.length;
  expect(afterNew).toBeGreaterThan(0);
  await receive(middleware, generation("g1"));
  await receive(middleware, generation("g2"));
  await receive(middleware, generation("g1"));
  expect(refetch.mock.calls.length).toBe(afterNew);
});
