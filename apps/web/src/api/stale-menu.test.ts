import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery } from "../pages/data";
import { api } from "./client";
import { EARLY_READS_KEY } from "../pages/early-read";
import { shellQueryKey } from "../pages/shell-key";
import {
  cacheQuery,
  EXPECT_EVERY_MS,
  EXPECT_FOR_MS,
  expectPublish,
  VERSION_EVERY_MS,
  VERSION_RETRY_MS,
  watchVersion,
} from "./answer-cache";
import {
  GENERATION_HEADER,
  MISSING_PAGE_REFRESH_MS,
  pageOfCall,
  refreshStaleMenu,
} from "./stale-menu";

const answers = vi.hoisted(() => ({ status: 404, versions: 0 }));
vi.mock("./client", async (importOriginal) => {
  const original = await importOriginal<typeof import("./client")>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://localhost:3000",
      fetch: (request: Request) =>
        Promise.resolve(
          new URL(request.url).pathname === "/api/v1/cache"
            ? // A deploy has changed the version: each read of it is a new one.
              new Response(
                JSON.stringify({
                  version: `v${String((answers.versions += 1))}`,
                  fresh_seconds: 300,
                }),
                { headers: { "content-type": "application/json" } },
              )
            : new Response(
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
  ["GET", "/api/v1/pages/members%2Fbase", "members/base"],
  ["GET", "/api/v1/pages/members/base", "members/base"],
  ["POST", "/api/v1/pages/members/base/read", "members/base"],
  [
    "POST",
    "/api/v1/pages/partners/%5Bpartner%5D/read?x=1",
    "partners/[partner]",
  ],
])("names the page of %s %s", (method, url, page) => {
  expect(pageOfCall(`http://localhost${url}`, method)).toBe(page);
});

it.each([
  ["POST", "/api/v1/pages/members/base/export"],
  ["POST", "/api/v1/pages/members/base/opened"],
  ["GET", "/api/v1/pages/members/base/preview"],
  ["POST", "/api/v1/pages/members/base"],
])(
  "names no page for %s %s: a miss there says nothing of the menu",
  (method, url) => {
    expect(pageOfCall(`http://localhost${url}`, method)).toBeNull();
  },
);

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

const answered = (
  status: number,
  path: string,
  code = status === 404 ? "page_not_found" : "ok",
  suffix = "read",
) => ({
  request: new Request(`http://localhost/api/v1/pages/${path}/${suffix}`, {
    method: "POST",
  }),
  response: new Response(JSON.stringify({ code }), { status }),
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
  // An export, a preview, or an entity page whose key is unknown: the page is held.
  await receive(
    middleware,
    answered(404, "members/base", "not_found", "export"),
  );
  await receive(middleware, answered(404, "partners/[partner]", "not_found"));
  await receive(middleware, {
    request: new Request("http://localhost/api/v1/pages/members/base/preview"),
    response: new Response(JSON.stringify({ code: "page_not_found" }), {
      status: 404,
    }),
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

it("asks every second after a saved target, until the version changes or a minute passes", async () => {
  const interval = cacheQuery.refetchInterval;
  if (typeof interval !== "function") throw new Error("a function");
  const asked = () => interval({ state: { status: "success" } } as never);
  const client = new QueryClient();
  // A minute after the save, the tab is back to its minute's check.
  await expectPublish(client, Date.now() - EXPECT_FOR_MS - 1);
  expect(asked()).toBe(VERSION_EVERY_MS);
  const stop = watchVersion(client);
  try {
    await vi.waitFor(() => {
      expect(client.getQueryData(cacheQuery.queryKey)).toBeDefined();
    });
    const before = answers.versions;
    const expecting = expectPublish(client);
    expect(asked()).toBe(EXPECT_EVERY_MS);
    await expecting;
    // Every read here is a new version: the first one ends the watch.
    await vi.waitFor(() => {
      expect(answers.versions).toBeGreaterThan(before);
      expect(asked()).toBe(VERSION_EVERY_MS);
    });
  } finally {
    stop();
    client.clear();
  }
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

it("reads the menu and the version at a new generation, and every answer once", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 300_000, retry: false } },
  });
  const reads = { shell: 0, page: 0 };
  const shell = new QueryObserver(client, {
    queryKey: shellQueryKey,
    staleTime: Infinity,
    queryFn: () => {
      reads.shell += 1;
      return Promise.resolve({ groups: [] });
    },
  });
  const page = new QueryObserver(client, {
    queryKey: ["pages", "page", "sales/overview"],
    queryFn: () => {
      reads.page += 1;
      return Promise.resolve({ path: "sales/overview" });
    },
  });
  const stops = [
    shell.subscribe(() => undefined),
    page.subscribe(() => undefined),
    // As the app's own: the version asked, and a new one asks every answer.
    watchVersion(client, null),
  ];
  await settle();
  expect(reads).toEqual({ shell: 1, page: 1 });
  const middleware = refreshStaleMenu(client);
  await receive(middleware, generation("g1"));
  // The first request a stale tab makes after a deploy is a refusal: it counts.
  await receive(middleware, generation("g2", 401));
  await settle();
  // One new header value: the page is read exactly once more, not twice.
  expect(reads.page).toBe(2);
  expect(reads.shell).toBeGreaterThanOrEqual(2);
  // The same generation again asks nothing.
  const before = { ...reads };
  await receive(middleware, generation("g2"));
  await settle();
  expect(reads).toEqual(before);
  for (const stop of stops) stop();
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
