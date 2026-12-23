import { afterEach, expect, it } from "vitest";
import { shellQuery, type Shell } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";

afterEach(() => {
  close();
  for (const key of Object.keys(localStorage))
    if (key.startsWith("mb-page-rail:") || key === "mb-nav-template")
      localStorage.removeItem(key);
});

const chosen = (parts: Shell["parts"]) =>
  openAt("/", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...structuredClone(SHELL),
      parts,
    });
  });

it("opens the project's page where the home was, at the page's address", async () => {
  const { router } = await chosen({
    screens: { home: { page: "sales/overview" } },
  });
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
});

it("keeps our home when the api names none for this person", async () => {
  const { router } = await chosen(undefined);
  expect(router.state.location.pathname).toBe("/");
});

it("draws the navigation over the screen when the project chose top", async () => {
  await chosen({ nav: { template: "top", hide: [], order: [] } });
  await expect
    .poll(() => document.querySelector("header.top-nav"))
    .not.toBeNull();
  expect(document.querySelector("aside[aria-label=Navigation]")).toBeNull();
});
