import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { vi } from "vitest";
import { api } from "../api/client";
import type { Saved, SavedState } from "./queries";
import { savedQuery, savedStateQuery } from "./queries";

/** Three folders, two deep, and items in them, as GET /me/saved answers. */
export const SAVED: Saved = {
  folders: [
    { id: "f1", name: "Q4 review", parent_id: null, position: 0, count: 2 },
    { id: "f2", name: "Board pack", parent_id: "f1", position: 0, count: 1 },
    { id: "f3", name: "To read", parent_id: null, position: 1, count: 1 },
  ],
  items: [
    {
      kind: "metric",
      target: "shop.sales",
      position: 0,
      name: null,
      block: null,
      folder_id: "f2",
      created_at: "2026-11-29T10:00:00.000Z",
      label: "Sales",
      href: "/catalog/metrics/shop/sales",
      link_target: { kind: "metric", key: { dataset: "shop", name: "sales" } },
      state: "ok",
    },
    {
      kind: "page",
      target: "sales/overview",
      position: 0,
      name: null,
      block: null,
      folder_id: "f1",
      created_at: "2026-11-28T10:00:00.000Z",
      label: "Sales overview",
      href: "/pages/sales/overview",
      link_target: { kind: "page", key: { path: "sales/overview" } },
      state: "ok",
    },
    {
      kind: "report",
      target: "q4.html",
      position: 0,
      name: null,
      block: null,
      folder_id: "f3",
      created_at: "2026-11-01T10:00:00.000Z",
      label: "Q4 report",
      href: "/reports/q4.html",
      link_target: { kind: "report", key: { path: "q4.html" } },
      state: "ok",
    },
  ],
  pinned_count: 2,
};

export const seedSaved = (client: QueryClient, saved: Saved = SAVED) => {
  client.setQueryData(savedQuery.queryKey, saved);
};
export const seedState = (
  client: QueryClient,
  kind: "page" | "metric",
  target: string,
  state: SavedState,
) => {
  client.setQueryData(savedStateQuery(kind, target).queryKey, state);
};

/** What `openapi-fetch` hands back for a status and a body. */
export const answer = (status: number, body: unknown) =>
  (status < 400
    ? { data: body, response: new Response(null, { status }) }
    : { error: body, response: new Response(null, { status }) }) as never;

/** A mutation settles, then the query cache and React each take a turn. */
export const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });

export const type = (input: HTMLInputElement, value: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

/** What the api answers to the reads a refresh asks for, so a change settles. Any other read never answers. */
export const mockReads = (
  state: SavedState,
  saved: Saved = SAVED,
  pins: unknown = { items: [], revision: "r" },
) =>
  vi
    .spyOn(api, "GET")
    .mockImplementation(((path: string) =>
      path === "/api/v1/me/saved/state"
        ? Promise.resolve(answer(200, state))
        : path === "/api/v1/me/pins"
          ? Promise.resolve(answer(200, pins))
          : path === "/api/v1/me/saved"
            ? Promise.resolve(answer(200, saved))
            : new Promise(() => undefined)) as never);
