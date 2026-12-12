import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { loadOpening, openPagePath } from "./opening";
import { preloadRenderers } from "./pages/blocks/renderers";

vi.mock("./pages/blocks/renderers", () => ({ preloadRenderers: vi.fn() }));

const kept = (path: string) => {
  const client = new QueryClient();
  client.setQueryData(["pages", "page", path], { sections: [] });
  vi.mocked(preloadRenderers).mockResolvedValue(undefined);
  return client;
};

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(preloadRenderers).mockReset();
});

it.each([
  ["/pages/management/overview", "management/overview"],
  ["/pages/a%20b", "a b"],
  ["/pages/", null],
  ["/pages/%E0", null],
  ["/catalog", null],
])("names the page %s opens", (pathname, path) => {
  expect(openPagePath(pathname)).toBe(path);
});

it("waits for the route's code and the kept page's renderers", async () => {
  const client = new QueryClient();
  const page = { sections: [{ blocks: [{ trend: { metric: "m" } }] }] };
  client.setQueryData(["pages", "page", "management/overview"], page);
  const route = Promise.withResolvers<undefined>();
  const renderers = Promise.withResolvers<undefined>();
  vi.mocked(preloadRenderers).mockReturnValue(renderers.promise);
  let done = false;
  const opening = loadOpening(
    { load: () => route.promise },
    client,
    "/pages/management/overview",
    10_000,
  ).then(() => {
    done = true;
  });
  expect(preloadRenderers).toHaveBeenCalledWith(page);
  route.resolve(undefined);
  await route.promise;
  await Promise.resolve();
  expect(done).toBe(false);
  renderers.resolve(undefined);
  await opening;
  expect(done).toBe(true);
});

it("renders after the wait however far the code still is", async () => {
  vi.useFakeTimers();
  vi.mocked(preloadRenderers).mockReturnValue(new Promise(() => undefined));
  const client = new QueryClient();
  client.setQueryData(["pages", "page", "x"], { sections: [] });
  let done = false;
  const opening = loadOpening(
    { load: () => new Promise(() => undefined) },
    client,
    "/pages/x",
    150,
  ).then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(149);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await opening;
  expect(done).toBe(true);
});

it("waits for nothing on a first visit, or on a screen that is not a page", async () => {
  const load = vi.fn(() => new Promise<undefined>(() => undefined));
  for (const pathname of ["/pages/management/overview", "/catalog"])
    await expect(
      loadOpening({ load }, new QueryClient(), pathname, 10_000),
    ).resolves.toBeUndefined();
  expect(load).not.toHaveBeenCalled();
});

it("never fails, as the screen reports its own", async () => {
  await expect(
    loadOpening(
      { load: () => Promise.reject(new Error("offline")) },
      kept("x"),
      "/pages/x",
    ),
  ).resolves.toBeUndefined();
});
