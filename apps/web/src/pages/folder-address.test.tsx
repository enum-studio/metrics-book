import type { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { ApiError } from "../api/client";
import { pageQuery, shellQuery } from "./data";
import { close, openAt, SHELL } from "./test-open";

afterEach(close);

/** The api answers no page at this address. */
const none = (path: string) => (client: QueryClient) => {
  client
    .getQueryCache()
    .build(client, { queryKey: pageQuery(path).queryKey })
    .setState({
      status: "error",
      error: new ApiError(404, "not_found", "No page"),
      fetchStatus: "idle",
    });
};
const heading = () => document.querySelector("h1")?.textContent;

it("opens the first page in a folder's address, with the filters it holds", async () => {
  const { router } = await openAt("/pages/sales?country=DK", none("sales"));
  await vi.waitFor(async () => {
    await act(() => Promise.resolve());
    expect(router.state.location.pathname).toBe("/pages/sales/overview");
  });
  expect(router.state.location.search).toMatchObject({ country: "DK" });
  // Back leaves the folder's address behind.
  expect(router.history.length).toBe(1);
});

it.each([
  ["a page that is not there", "sales/gone"],
  ["the start of a folder's name", "sal"],
])("says there is no page for %s", async (_, path) => {
  const { router } = await openAt(`/pages/${path}`, none(path));
  expect(heading()).toBe("Page not found");
  expect(router.state.location.pathname).toBe(`/pages/${path}`);
});

it("opens no entity page without its entity", async () => {
  const { router } = await openAt("/pages/sales", (client) => {
    none("sales")(client);
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      groups: SHELL.groups.map((group) => ({
        ...group,
        pages: group.pages.filter(({ path }) => path.includes("[")),
      })),
    });
  });
  expect(heading()).toBe("Page not found");
  expect(router.state.location.pathname).toBe("/pages/sales");
});
