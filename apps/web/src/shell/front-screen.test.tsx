import { afterEach, expect, it } from "vitest";
import { shellQuery, type Shell } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";

afterEach(() => {
  close();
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
