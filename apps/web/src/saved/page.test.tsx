import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { close, openAt } from "../pages/test-open";
import { pageQuery } from "../pages/data";
import type { Page } from "../pages/data";
import { PAGE } from "../pages/test-open";
import { savedQuery, type Saved } from "./queries";
import {
  answer,
  mockReads,
  SAVED,
  seedSaved,
  settle,
  type,
} from "./test-saved";

afterEach(() => {
  vi.restoreAllMocks();
  close();
});

const NONE = { pinned: false, saved: false, folder_id: null };
const show = async (path = "/saved", saved = SAVED) => {
  mockReads(NONE, saved);
  return openAt(path, (client) => {
    seedSaved(client, saved);
  });
};
const click = async (element: Element | null | undefined) => {
  if (!(element instanceof HTMLElement)) throw new Error("nothing to click");
  act(() => {
    element.click();
  });
  await settle();
};
const text = (selector: string) =>
  [...document.querySelectorAll(selector)].map((each) => each.textContent);
/** The sidebar's Your space: a group per section, like a team's pages. */
const tree = () => document.querySelector("aside nav[aria-label='Your space']");
const popButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".pop button")].find(
    (each) => each.textContent.includes(label),
  );
const menuFor = (label: string) =>
  document.querySelector(`button[aria-label="Options for ${label}"]`);
const sections = () =>
  [...document.querySelectorAll("main section.space-section")].map((each) =>
    each.getAttribute("aria-label"),
  );

it("lists each section in the sidebar as a group, with no second list", async () => {
  await show();
  const groups = [...(tree()?.querySelectorAll("section") ?? [])];
  expect(groups.map((each) => each.getAttribute("aria-label"))).toEqual([
    "Q4 review",
    "To read",
  ]);
  expect(
    document.querySelector("aside nav[aria-label='Your space sections']"),
  ).toBeNull();
  expect(document.querySelector("h1")?.textContent).toBe("Your space");
});

it("draws every section in order with its items and sub-sections", async () => {
  await show();
  expect(sections()).toEqual(["Q4 review", "Board pack", "To read"]);
  expect(
    [...document.querySelectorAll("main h2, main h3")].map(
      (each) => `${each.tagName} ${each.textContent}`,
    ),
  ).toEqual(["H2 Q4 review", "H3 Board pack", "H2 To read"]);
  expect(text("#section-f1 > ul .sv-text")).toEqual(["Sales overviewPage"]);
  expect(text("#section-f2 .sv-text")).toEqual(["SalesMetric"]);
  expect(text("#section-f3 .sv-text")).toEqual(["Q4 reportReport"]);
  expect(
    document.querySelector("#section-f2 a.font-medium")?.getAttribute("href"),
  ).toBe("/catalog/metrics/shop/sales");
});

it("keeps the order the person gave, and lists what sits in no section last", async () => {
  const [metric, page, report] = SAVED.items;
  if (!metric || !page || !report) throw new Error("no fixture");
  await show("/saved", {
    ...SAVED,
    items: [
      { ...metric, folder_id: "f3", position: 1 },
      { ...report, position: 0 },
      { ...page, folder_id: null, position: 0 },
    ],
  });
  expect(text("#section-f3 .sv-text")).toEqual([
    "Q4 reportReport",
    "SalesMetric",
  ]);
  expect(sections().at(-1)).toBe("Not in a section");
  expect(text("#section-none .sv-text")).toEqual(["Sales overviewPage"]);
});

it("opens one section in the URL under its name, with a way back", async () => {
  await show("/saved?folder=f1");
  expect(document.querySelector("h1")?.textContent).toBe("Q4 review");
  expect(
    document.querySelector("main .page-note a")?.getAttribute("href"),
  ).toBe("/saved");
  expect(document.querySelector("main h2")).toBeNull();
  expect(document.querySelector("main h3")?.textContent).toBe("Board pack");
});

it("opens a sub-section from its row in the sidebar, marked as open", async () => {
  const { router } = await show();
  await click(tree()?.querySelector("a[href='/saved?folder=f2']"));
  expect(router.state.location.search).toEqual({ folder: "f2" });
  expect(document.querySelector("h1")?.textContent).toBe("Board pack");
  expect(
    tree()?.querySelector("[aria-current=page]")?.getAttribute("href"),
  ).toBe("/saved?folder=f2");
});

it("has the sections in the menu drawer on a phone", async () => {
  await show("/saved?folder=f3");
  const open = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Open the navigation"]',
  );
  const drawer = document.querySelector<HTMLDialogElement>(
    'dialog[aria-label="Navigation"]',
  );
  if (!open || !drawer) throw new Error("no mobile navigation");
  Object.defineProperty(drawer, "showModal", {
    value: () => {
      drawer.setAttribute("open", "");
    },
  });
  await click(open);
  const inDrawer = drawer.querySelector("nav[aria-label='Your space']");
  expect(
    [...(inDrawer?.querySelectorAll("section") ?? [])].map((each) =>
      each.getAttribute("aria-label"),
    ),
  ).toEqual(["Q4 review", "To read"]);
});

it("keeps the sections in the sidebar on every other page", async () => {
  await openAt("/catalog", (client) => {
    seedSaved(client);
  });
  expect(tree()?.querySelectorAll("section")).toHaveLength(2);
});

it("says how to fill an empty section, and how to start a space", async () => {
  await show("/saved?folder=f3", {
    ...SAVED,
    items: [],
    folders: SAVED.folders.map((each) => ({ ...each, count: 0 })),
  });
  expect(document.querySelector(".space-empty")?.textContent).toContain(
    "pick To read",
  );
  close();
  await show("/saved", { ...SAVED, items: [], folders: [] });
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "Make your first section",
  );
});

it("says a section is gone when the URL names one that is not", async () => {
  await show("/saved?folder=nope");
  expect(document.querySelector("h1")?.textContent).toBe("Section not found");
});

it("says while it loads", async () => {
  await openAt("/saved");
  expect(document.querySelector("[data-loading]")?.textContent).toContain(
    "Your space",
  );
});

it("shows the api's refusal to someone who cannot save", async () => {
  await openAt("/saved", (client: QueryClient) => {
    client
      .getQueryCache()
      .build(client, { queryKey: savedQuery.queryKey })
      .setState({
        status: "error",
        error: new ApiError(
          403,
          "saved.person_required",
          "Only a person can save.",
        ),
      });
  });
  expect(document.querySelector("[data-refusal]")?.textContent).toContain(
    "Only a person can save.",
  );
});

it("shows an error with a way to retry", async () => {
  await openAt("/saved", (client: QueryClient) => {
    client
      .getQueryCache()
      .build(client, { queryKey: savedQuery.queryKey })
      .setState({
        status: "error",
        error: new ApiError(500, "internal", "Saved is down."),
      });
  });
  expect(document.querySelector("[role=alert]")?.textContent).toContain(
    "Saved is down.",
  );
  expect(document.querySelector("[role=alert] button")?.textContent).toBe(
    "Try again",
  );
});

const changed = (body: object) =>
  answer(200, {
    changed: true,
    folder_id: null,
    position: 0,
    name: null,
    ...body,
  });

it("moves an item to another section, and Undo moves it back", async () => {
  const patch = vi
    .spyOn(api, "PATCH")
    .mockResolvedValue(
      changed({ kind: "metric", target: "shop.sales", folder_id: "f3" }),
    );
  await show();
  await click(menuFor("Sales"));
  expect(popButton("Remove from Your space")).toBeDefined();
  await click(popButton("To read"));
  expect(patch).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    body: { kind: "metric", target: "shop.sales", folder_id: "f3" },
  });
  expect(document.querySelector(".saved-undo")?.textContent).toContain(
    "Moved Sales to To read",
  );
  await click(document.querySelector(".saved-undo button"));
  expect(patch).toHaveBeenLastCalledWith("/api/v1/me/saved/items", {
    body: { kind: "metric", target: "shop.sales", folder_id: "f2" },
  });
});

it("moves an item down its section, and renames it", async () => {
  const [metric, page] = SAVED.items;
  if (!metric || !page) throw new Error("no fixture");
  const both = {
    ...SAVED,
    items: [
      { ...page, position: 0 },
      { ...metric, folder_id: "f1", position: 1 },
    ],
  };
  const patch = vi
    .spyOn(api, "PATCH")
    .mockResolvedValue(changed({ kind: "page", target: "sales/overview" }));
  await show("/saved", both);
  await click(menuFor("Sales overview"));
  expect(popButton("Move up")?.disabled).toBe(true);
  await click(popButton("Move down"));
  expect(patch).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    body: { kind: "page", target: "sales/overview", index: 1 },
  });
  await click(menuFor("Sales"));
  const field = document.querySelector<HTMLInputElement>(".pop input");
  if (field === null) throw new Error("no name field");
  type(field, " Monday sales ");
  await click(popButton("Rename"));
  expect(patch).toHaveBeenLastCalledWith("/api/v1/me/saved/items", {
    body: { kind: "metric", target: "shop.sales", name: "Monday sales" },
  });
});

it("removes an item, and Undo files it back in its section", async () => {
  const del = vi
    .spyOn(api, "DELETE")
    .mockResolvedValue(answer(200, { removed: true }));
  const put = vi.spyOn(api, "PUT").mockResolvedValue(
    answer(200, {
      changed: true,
      kind: "page",
      target: "sales/overview",
      folder_id: "f1",
    }),
  );
  await show();
  await click(menuFor("Sales overview"));
  await click(popButton("Remove from Your space"));
  expect(del).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    params: { query: { kind: "page", target: "sales/overview" } },
  });
  expect(document.querySelector(".saved-undo")?.textContent).toContain(
    "Removed Sales overview from Q4 review",
  );
  await click(document.querySelector(".saved-undo button"));
  expect(put).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    body: { kind: "page", target: "sales/overview", folder_id: "f1" },
  });
});

it("unpins a metric whose number is hidden from Pinned, with no Undo", async () => {
  mockReads(NONE, SAVED, {
    items: [
      {
        kind: "metric",
        target: "shop.cost",
        position: 0,
        label: "Cost",
        href: "/catalog/metrics/shop/cost",
        link_target: null,
        state: "hidden",
      },
    ],
    revision: "r",
  });
  const del = vi
    .spyOn(api, "DELETE")
    .mockResolvedValue(answer(200, { changed: true, count: 0, revision: "s" }));
  await openAt("/saved?folder=pinned", (client) => {
    seedSaved(client);
  });
  await settle();
  await click(document.querySelector("button[aria-label='Remove Cost']"));
  expect(del).toHaveBeenCalledWith("/api/v1/me/pins", {
    params: { query: { kind: "metric", target: "shop.cost" } },
  });
  expect(document.querySelector(".saved-undo")?.textContent).toBe(
    "Removed Cost",
  );
});

it("shows the refusal when a move is refused", async () => {
  vi.spyOn(api, "PATCH").mockRejectedValue(
    new ApiError(404, "saved.folder_unavailable", "That folder is gone."),
  );
  await show();
  await click(menuFor("Sales"));
  await click(popButton("To read"));
  expect(document.querySelector(".pop [role=alert]")?.textContent).toBe(
    "That folder is gone.",
  );
});

it("moves a section down, renames it, and deletes it with Undo", async () => {
  const undo = {
    folder: { id: "f3", name: "To read", parent_id: null, position: 1 },
    folder_ids: ["f3"],
    items: [{ kind: "report", target: "q4.html" }],
  };
  const patch = vi
    .spyOn(api, "PATCH")
    .mockResolvedValue(answer(200, { ...SAVED.folders[0], position: 1 }));
  const del = vi
    .spyOn(api, "DELETE")
    .mockResolvedValue(answer(200, { removed: true, undo }));
  const post = vi.spyOn(api, "POST").mockResolvedValue(
    answer(200, {
      restored: true,
      previous_id: "f3",
      folder: { ...undo.folder, id: "f8", count: 1 },
    }),
  );
  await show();
  await click(menuFor("Q4 review"));
  expect(popButton("Move up")?.disabled).toBe(true);
  await click(popButton("Move down"));
  expect(patch).toHaveBeenCalledWith("/api/v1/me/saved/folders/{id}", {
    params: { path: { id: "f1" } },
    body: { index: 1 },
  });
  await click(menuFor("To read"));
  const field = document.querySelector<HTMLInputElement>(".pop input");
  if (field === null) throw new Error("no name field");
  type(field, " Later ");
  await click(popButton("Rename"));
  expect(patch).toHaveBeenLastCalledWith("/api/v1/me/saved/folders/{id}", {
    params: { path: { id: "f3" } },
    body: { name: "Later" },
  });
  await click(menuFor("To read"));
  expect(popButton("Delete section")?.textContent).toContain(
    "Its 1 items move to Not in a section",
  );
  await click(popButton("Delete section"));
  expect(del).toHaveBeenCalledWith("/api/v1/me/saved/folders/{id}", {
    params: { path: { id: "f3" } },
  });
  await click(document.querySelector(".saved-undo button"));
  expect(post).toHaveBeenCalledWith("/api/v1/me/saved/folders/restore", {
    body: { undo },
  });
});

it("shows the refusal when a section name is taken", async () => {
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(
      409,
      "saved.name_taken",
      "A folder with that name exists.",
      undefined,
      undefined,
      {
        field: "name",
        value: "To read",
        rule: "Names are unique within a folder",
        suggestion: "Pick another name.",
      },
    ),
  );
  await show();
  await click(
    [...document.querySelectorAll("main button")].find(
      (each) => each.textContent === "New section",
    ),
  );
  const field = document.querySelector<HTMLInputElement>(".pop input");
  if (field === null) throw new Error("no name field");
  type(field, "To read");
  await click(popButton("Create"));
  expect(document.querySelector(".pop [role=alert]")?.textContent).toBe(
    "A folder with that name exists. Pick another name.",
  );
});

it("makes a section inside the open one and opens it", async () => {
  const post = vi.spyOn(api, "POST").mockResolvedValue(
    answer(200, {
      id: "f9",
      name: "Notes",
      parent_id: "f3",
      position: 0,
      count: 0,
    }),
  );
  const { router } = await show("/saved?folder=f3");
  await click(
    [...document.querySelectorAll("button")].find(
      (each) => each.textContent === "New section inside",
    ),
  );
  const field = document.querySelector<HTMLInputElement>(".pop input");
  if (field === null) throw new Error("no name field");
  type(field, "Notes");
  await click(popButton("Create"));
  expect(post).toHaveBeenCalledWith("/api/v1/me/saved/folders", {
    body: { name: "Notes", parent_id: "f3" },
  });
  expect(router.state.location.search).toEqual({ folder: "f9" });
});

it("will not make a section inside one that is three deep", async () => {
  const deep = {
    ...SAVED,
    folders: [
      ...SAVED.folders,
      { id: "f4", name: "Third", parent_id: "f2", position: 0, count: 0 },
    ],
  };
  await show("/saved?folder=f4", deep);
  const inside = [...document.querySelectorAll("button")].find(
    (each) => each.textContent === "New section inside",
  );
  expect(inside?.disabled).toBe(true);
});

it("lists the pins under Pinned, a metric whose number is hidden named so", async () => {
  mockReads(NONE, SAVED, {
    items: [
      {
        kind: "metric",
        target: "shop.sales",
        position: 0,
        label: "Sales",
        href: "/catalog/metrics/shop/sales",
        state: "ok",
      },
      {
        kind: "metric",
        target: "shop.cost",
        position: 1,
        label: "Cost",
        href: "/catalog/metrics/shop/cost",
        state: "hidden",
      },
    ],
    revision: "r",
  });
  await openAt("/saved?folder=pinned", (client) => {
    seedSaved(client);
  });
  await settle();
  expect(document.querySelector("h1")?.textContent).toBe("Pinned");
  expect(text(".sv-list .sv-text")).toEqual([
    "Salesmetric",
    "CostHidden for you",
  ]);
});

const BLOCK_PAGE: Page = {
  ...PAGE,
  sections: [
    { title: "Trend", blocks: [{ kpi_tiles: { metrics: ["shop.sales"] } }] },
  ],
};
const withBlock = (filters: Record<string, string> | null): Saved => ({
  ...SAVED,
  items: [
    {
      kind: "block",
      target: "6a1d3c52-0000-4000-8000-000000000001",
      position: 0,
      name: null,
      block: {
        page: "sales/overview",
        place: "0.0",
        kind: "kpi_tiles",
        filters,
      },
      folder_id: "f3",
      created_at: "2026-12-10T10:00:00.000Z",
      label: "Kpi tiles on Sales overview",
      href: "/pages/sales/overview",
      link_target: { kind: "page", key: { path: "sales/overview" } },
      state: "ok",
    },
  ],
});

it("draws a block from its page, saying which filters it keeps", async () => {
  mockReads(NONE, withBlock({ country: "DK" }));
  await openAt("/saved?folder=f3", (client) => {
    seedSaved(client, withBlock({ country: "DK" }));
    client.setQueryData(pageQuery("sales/overview").queryKey, BLOCK_PAGE);
  });
  const block = document.querySelector(".space-block");
  expect(block?.getAttribute("aria-label")).toBe("Kpi tiles on Sales overview");
  expect(block?.querySelector(".sv-sub-line")?.textContent).toBe(
    "Sales overview · Country: DK",
  );
  expect(block?.querySelector("[data-block=kpi_tiles]")).not.toBeNull();
});

it("says under a kept block why its Month to date is the month before", async () => {
  mockReads(NONE, withBlock(null));
  await openAt("/saved?folder=f3", (client) => {
    seedSaved(client, withBlock(null));
    client.setQueryData(pageQuery("sales/overview").queryKey, {
      ...BLOCK_PAGE,
      days: { today: "2027-01-01", through: "2026-12-31" },
    });
  });
  expect(
    document.querySelector(".space-block [data-stepped-back]")?.textContent,
  ).toBe("January has no complete day yet, so this is December.");
});

it("says nothing of the month before under a kept block that leaves the period out", async () => {
  mockReads(NONE, withBlock(null));
  await openAt("/saved?folder=f3", (client) => {
    seedSaved(client, withBlock(null));
    client.setQueryData(pageQuery("sales/overview").queryKey, {
      ...BLOCK_PAGE,
      sections: [
        {
          title: "Trend",
          blocks: [{ kpi_tiles: { metrics: ["shop.sales"], period: false } }],
        },
      ],
      days: { today: "2027-01-01", through: "2026-12-31" },
    });
  });
  expect(
    document.querySelector(".space-block [data-block=kpi_tiles]"),
  ).not.toBeNull();
  expect(document.querySelector("[data-stepped-back]")).toBeNull();
});

it("draws nothing of a block whose page the person can no longer open", async () => {
  mockReads(NONE, withBlock(null));
  await openAt("/saved?folder=f3", (client) => {
    seedSaved(client, withBlock(null));
    client
      .getQueryCache()
      .build(client, { queryKey: pageQuery("sales/overview").queryKey })
      .setState({
        status: "error",
        error: new ApiError(404, "not_found", "No such page."),
      });
  });
  expect(document.querySelector(".space-block")).toBeNull();
  expect(document.querySelector("[data-block]")).toBeNull();
});

it.each([
  ["orders.country", true],
  ["orders.removed", false],
] as const)(
  "uses a saved table split only while the card offers %s",
  async (split, offered) => {
    const saved = withBlock({ country: "DK", "table.orders.date.2.by": split });
    mockReads(NONE, saved);
    const held: QueryClient[] = [];
    await openAt("/saved?folder=f3", (client) => {
      held.push(client);
      seedSaved(client, saved);
      client.setQueryData(pageQuery("sales/overview").queryKey, {
        ...BLOCK_PAGE,
        filters: ["country"],
        sections: [
          {
            blocks: [
              {
                table: {
                  rows: "orders.date",
                  splits: [{ rows: "orders.date" }, { rows: "orders.country" }],
                  columns: [],
                },
              },
            ],
          },
        ],
      });
    });
    const reads = held[0]
      ?.getQueryCache()
      .findAll({ queryKey: ["pages", "read"] });
    expect(reads).toHaveLength(1);
    const query = JSON.stringify(reads?.[0]?.queryKey);
    expect(query.includes('"table.orders.date.by":"orders.country"')).toBe(
      offered,
    );
    expect(query).not.toContain("orders.removed");
    const caption = document.querySelector(
      ".space-block .sv-sub-line",
    )?.textContent;
    expect(caption).toContain("Country: DK");
    expect(caption?.includes("By ")).toBe(offered);
    expect(caption).not.toContain("removed");
  },
);

it("reads a kept step under the name its chart has on the page now", async () => {
  // Kept when another chart of the same metric stood before it.
  const saved = withBlock({ country: "DK", "trend.sales.2.grain": "week" });
  mockReads(NONE, saved);
  const held: QueryClient[] = [];
  await openAt("/saved?folder=f3", (client) => {
    held.push(client);
    seedSaved(client, saved);
    client.setQueryData(pageQuery("sales/overview").queryKey, {
      ...BLOCK_PAGE,
      filters: ["country"],
      sections: [
        {
          blocks: [
            {
              trend: {
                metrics: [{ dataset: "shop", metric: "sales" }],
                grain: "month",
                window: 13,
              },
            },
          ],
        },
      ],
    });
  });
  const reads = held[0]
    ?.getQueryCache()
    .findAll({ queryKey: ["pages", "read"] })
    .map(({ queryKey }) => JSON.stringify(queryKey));
  expect(reads).toHaveLength(1);
  expect(reads?.[0]).toContain('"trend.sales.grain":"week"');
  expect(reads?.[0]).not.toContain("trend.sales.2.grain");
  expect(document.querySelector(".sv-sub-line")?.textContent).toContain(
    "By week",
  );
});
