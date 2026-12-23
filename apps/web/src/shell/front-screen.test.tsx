import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ownHomeQuery } from "../api/curation";
import { shellQuery, type Shell } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";

afterEach(() => {
  close();
  vi.unstubAllGlobals();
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

it("keeps our home, and stops asking, when the read it waits for fails", async () => {
  let asked = 0;
  vi.stubGlobal("fetch", (request: Request) => {
    if (request.url.includes("/api/v1/me/home")) asked += 1;
    return Promise.resolve(new Response("{}", { status: 400 }));
  });
  localStorage.setItem("mb-page-rail:team:person:viewer", "finance");
  const { router } = await openAt("/", (client) => {
    client.setQueryData(shellQuery.queryKey, shellWith(home));
    client.removeQueries({ queryKey: ownHomeQuery.queryKey });
    client.setQueryDefaults(ownHomeQuery.queryKey, { retry: false });
  });
  await act(() => new Promise((done) => setTimeout(done, 300)));

  expect(title()).toBe("Home");
  expect(router.state.location.pathname).toBe("/");
  // Once when it is first read, once more as our home mounts on the failure.
  expect(asked).toBeLessThan(4);
});

it("waits for the person's own home before leaving a team's home", async () => {
  let answer: (response: Response) => void = () => undefined;
  vi.stubGlobal("fetch", (request: Request) =>
    request.url.includes("/api/v1/me/home")
      ? new Promise<Response>((done) => {
          answer = done;
        })
      : Promise.resolve(new Response("{}", { status: 404 })),
  );
  // A team of curation alone is known only from the person's own home.
  localStorage.setItem("mb-page-rail:team:person:viewer", "curated");
  const { router } = await openAt("/", (client) => {
    client.setQueryData(shellQuery.queryKey, shellWith(home));
    client.removeQueries({ queryKey: ownHomeQuery.queryKey });
  });
  await act(() => new Promise((done) => setTimeout(done, 100)));
  expect(router.state.location.pathname).toBe("/");

  await act(async () => {
    answer(
      Response.json({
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
      }),
    );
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

it("draws the navigation over the screen when the project chose top", async () => {
  await chosen({ nav: { template: "top", hide: [], order: [] } });
  await expect
    .poll(() => document.querySelector("header.top-nav"))
    .not.toBeNull();
  expect(document.querySelector("aside[aria-label=Navigation]")).toBeNull();
});
