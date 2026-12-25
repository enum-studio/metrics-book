import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { ownHomeQuery } from "../api/curation";
import { shellQuery, type Shell } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";

afterEach(() => {
  close();
  vi.restoreAllMocks();
  for (const key of Object.keys(localStorage))
    if (/^mb-(page-rail:|front:|nav-template)/u.test(key))
      localStorage.removeItem(key);
});

/** The test shell with one group of the finance team, and these parts. */
const shellWith = (parts: Shell["parts"]): Shell => ({
  ...structuredClone(SHELL),
  groups: [
    ...structuredClone(SHELL.groups),
    {
      name: "Money",
      teams: ["finance"],
      pages: structuredClone(SHELL.groups[0]?.pages.slice(0, 1) ?? []),
    },
  ],
  parts,
});
const chosen = (parts: Shell["parts"], path = "/") =>
  openAt(path, (client) => {
    client.setQueryData(shellQuery.queryKey, shellWith(parts));
  });
const home = { screens: { home: { page: "sales/overview" } } };
const title = () => document.querySelector("h1")?.textContent;

it("opens the project's page where the home was, at the page's address", async () => {
  const { router } = await chosen(home);
  await expect
    .poll(() => router.state.location.pathname)
    .toBe("/pages/sales/overview");
});

it("keeps our home when the api names none for this person", async () => {
  const { router } = await chosen(undefined);
  expect(router.state.location.pathname).toBe("/");
  await expect.poll(title).toBe("Home");
});

it("keeps a team's home ours, asked for in the address or remembered", async () => {
  const asked = await chosen(home, "/?team=finance");
  await expect.poll(title).toBe("Home");
  expect(asked.router.state.location.pathname).toBe("/");
  close();

  localStorage.setItem("mb-page-rail:team:person:viewer", "finance");
  const remembered = await chosen(home);
  await expect.poll(title).toBe("Home");
  expect(remembered.router.state.location.pathname).toBe("/");
});

/**
 * Answers the person's own home with `answer`, and every other read with a 404.
 * The client keeps the fetch it was made with, so the call itself is replaced.
 */
function ownHome(answer: () => Promise<unknown>) {
  const asked = vi.fn(answer);
  const read = (path: string) =>
    path === "/api/v1/me/home"
      ? asked()
      : Promise.resolve({
          error: {},
          response: new Response(null, { status: 404 }),
        });
  vi.spyOn(api, "GET").mockImplementation(read as unknown as typeof api.GET);
  return asked;
}
const unreadable = () =>
  Promise.resolve({
    error: {},
    response: new Response(null, { status: 400 }),
  });

/** The home with a team remembered and the person's own home not yet read. */
function remembering(team: string) {
  localStorage.setItem("mb-page-rail:team:person:viewer", team);
  return openAt("/", (client) => {
    client.setQueryData(shellQuery.queryKey, shellWith(home));
    client.removeQueries({ queryKey: ownHomeQuery.queryKey });
    client.setQueryDefaults(ownHomeQuery.queryKey, { retry: false });
  });
}

it("keeps our home, and stops asking, when the read it waits for fails", async () => {
  const asked = ownHome(unreadable);
  const { router } = await remembering("finance");
  await act(() => new Promise((done) => setTimeout(done, 300)));

  expect(title()).toBe("Home");
  expect(router.state.location.pathname).toBe("/");
  // Once when it is first read, once more as our home mounts on the failure.
  expect(asked).toHaveBeenCalled();
  expect(asked.mock.calls.length).toBeLessThan(4);
});

it("keeps our home for a team it cannot rule out, when that read fails", async () => {
  ownHome(unreadable);
  // A team of curation alone, and no home to know it by.
  const { router } = await remembering("curated");
  await act(() => new Promise((done) => setTimeout(done, 300)));

  expect(title()).toBe("Home");
  expect(router.state.location.pathname).toBe("/");
});

it("waits for the person's own home before leaving a team's home", async () => {
  let answer: (value: unknown) => void = () => undefined;
  const asked = ownHome(
    () =>
      new Promise((done) => {
        answer = done;
      }),
  );
  // A team of curation alone is known only from the person's own home.
  const { router } = await remembering("curated");
  await act(() => new Promise((done) => setTimeout(done, 100)));
  expect(asked).toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/");

  await act(async () => {
    answer({
      data: {
        fallback: false,
        sections: [
          {
            role: "curated",
            heading: "Curated",
            items: [],
            item_count: 0,
            declared: true,
            revision: "1",
          },
        ],
        next_cursor: null,
      },
      response: new Response(null, { status: 200 }),
    });
    await new Promise((done) => setTimeout(done, 100));
  });
  await expect.poll(title).toBe("Home");
  expect(router.state.location.pathname).toBe("/");
});

it("opens an app's screen where the project named one", async () => {
  const { router } = await chosen({
    screens: {
      home: {
        app: "planning",
        screen: "targets",
        path: "/targets",
        label: "Targets",
      },
    },
  });
  await expect
    .poll(() => router.state.location.pathname)
    .toBe("/apps/planning/targets");
});

it("keeps ours for an app path that could leave its app", async () => {
  const { router } = await chosen({
    screens: {
      home: {
        app: "planning",
        screen: "targets",
        path: "/../x",
        label: "Targets",
      },
    },
  });
  await expect.poll(title).toBe("Home");
  expect(router.state.location.pathname).toBe("/");
});

it("keeps an area of the catalog ours", async () => {
  const { router } = await chosen(
    { screens: { catalog: { page: "sales/overview" } } },
    "/catalog?area=sales",
  );
  expect(router.state.location.pathname).toBe("/catalog");
});

it("draws ours before the shell answers, unless this front was replaced", async () => {
  const unanswered = () =>
    openAt("/", (client) => {
      client.removeQueries({ queryKey: shellQuery.queryKey });
    });
  await unanswered();
  await expect.poll(title).toBe("Home");
  close();

  localStorage.setItem("mb-front:home", "1");
  await unanswered();
  expect(title()).not.toBe("Home");
});

it("draws a bar with no list and no column when the project chose none", async () => {
  await chosen({ nav: { template: "none", hide: [], order: [] } });
  await expect
    .poll(() => document.querySelector("header.top-nav a[href='/']"))
    .not.toBeNull();
  expect(document.querySelector("header.top-nav nav")).toBeNull();
  expect(document.querySelector("aside[aria-label=Navigation]")).toBeNull();
});
