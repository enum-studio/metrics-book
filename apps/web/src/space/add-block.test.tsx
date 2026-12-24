import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { pageQuery, type Page } from "../pages/data";
import { close, openAt, PAGE } from "../pages/test-open";
import { answer, mockReads, seedSaved, settle } from "../saved/test-saved";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";

afterEach(() => {
  vi.restoreAllMocks();
  close();
});

const BLOCKS: Page = {
  ...PAGE,
  sections: [
    {
      title: "Trend",
      blocks: [
        { kpi_tiles: { metrics: ["shop.sales"] } },
        { alerts: {} },
        { app: {} },
      ],
    },
  ],
};
const open = (seed: Parameters<typeof openAt>[1] = () => undefined) =>
  openAt("/pages/sales/overview?country=DK", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, BLOCKS);
    seedSaved(client);
    seed(client);
  });
const adds = () => [
  ...document.querySelectorAll<HTMLButtonElement>("button.space-add"),
];
const click = async (element: Element | null | undefined) => {
  if (!(element instanceof HTMLElement)) throw new Error("nothing to click");
  act(() => {
    element.click();
  });
  await settle();
};
const popButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".pop button")].find(
    (each) => each.textContent.includes(label),
  );

it("offers Add to Your space on a person's page blocks, but not on their alert list or an app's view", async () => {
  await open();
  expect(adds().map((each) => each.getAttribute("aria-label"))).toEqual([
    "Add kpi tiles to Your space",
  ]);
  expect(
    adds()[0]?.closest("[data-block]")?.getAttribute("data-block-id"),
  ).toBe("0.0");
});

it("adds the block to a section with the filters it keeps", async () => {
  const post = vi.spyOn(api, "POST").mockResolvedValue(
    answer(200, {
      changed: true,
      kind: "block",
      target: "6a1d3c52-0000-4000-8000-000000000001",
      folder_id: "f3",
    }),
  );
  mockReads({ pinned: false, saved: false, folder_id: null });
  await open();
  await click(adds()[0]);
  await click(popButton("To read"));
  await click(popButton("Add"));
  expect(post).toHaveBeenCalledWith("/api/v1/me/saved/blocks", {
    body: {
      page: "sales/overview",
      place: "0.0",
      filters: { country: "DK" },
      folder_id: "f3",
    },
  });
  expect(document.querySelector(".pop [role=status]")?.textContent).toContain(
    "Added to To read",
  );
});

it("always keeps the filters of a page that needs one of them", async () => {
  mockReads({ pinned: false, saved: false, folder_id: null });
  await open((client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...BLOCKS,
      filter_definitions: [
        {
          name: "country",
          kind: "dimension",
          dimension: "orders.country",
          needed: "one",
        },
      ],
    });
  });
  await click(adds()[0]);
  expect(popButton("Add")).toBeDefined();
  expect(document.querySelector(".space-keep")).toBeNull();
});

it("offers nothing to the demo's visitor or while viewing as someone", async () => {
  await open((client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "Anonymous",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
  });
  expect(adds()).toEqual([]);
  close();
  await open((client) => {
    client.setQueryData(viewingQuery.queryKey, {
      actor: { id: "a", email: "admin@example.com", name: "Admin" },
      target: { id: "b", email: "pat@example.com", name: "Pat" },
      remaining_seconds: 600,
    } as never);
  });
  expect(adds()).toEqual([]);
});

it("keeps the step a trend is drawn by, and never one it does not offer", async () => {
  mockReads({ pinned: false, saved: false, folder_id: null });
  const post = vi.spyOn(api, "POST").mockResolvedValue(
    answer(200, {
      changed: true,
      kind: "block",
      target: "6a1d3c52-0000-4000-8000-000000000001",
      folder_id: "f3",
    }),
  );
  const trends: Page = {
    ...PAGE,
    sections: [
      {
        blocks: ["sales", "orders"].map((metric) => ({
          trend: {
            metrics: [{ dataset: "shop", metric }],
            grain: "month",
            window: 13,
          },
        })),
      },
    ],
  };
  await openAt(
    "/pages/sales/overview?trend.sales.grain=week&trend.orders.grain=day",
    (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, trends);
      seedSaved(client);
    },
  );
  for (const [at, filters] of [
    { "trend.sales.grain": "week" },
    null,
  ].entries()) {
    await click(adds()[at]);
    await click(popButton("To read"));
    await click(popButton("Add"));
    expect(post).toHaveBeenLastCalledWith("/api/v1/me/saved/blocks", {
      body: expect.objectContaining({
        place: `0.${String(at)}`,
        filters,
      }) as unknown,
    });
  }
});
