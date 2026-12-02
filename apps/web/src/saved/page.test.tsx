import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { close, openAt } from "../pages/test-open";
import { savedQuery } from "./queries";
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
const tree = () =>
  document.querySelector("aside nav[aria-label='Saved folders']");
const popButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".pop button")].find(
    (each) => each.textContent.includes(label),
  );
const menuFor = (label: string) =>
  document.querySelector(`button[aria-label="Options for ${label}"]`);

it("shows All saved, Pinned, then the folders with counts, in the sidebar", async () => {
  await show();
  const links = [...(tree()?.querySelectorAll("a") ?? [])];
  expect(links.map((each) => each.textContent)).toEqual([
    "All saved3",
    "Pinned2",
    "Q4 review2",
    "To read1",
  ]);
  expect(links.map((each) => each.getAttribute("href"))).toEqual([
    "/saved",
    "/saved?folder=pinned",
    "/saved?folder=f1",
    "/saved?folder=f3",
  ]);
  expect(links.map((each) => each.getAttribute("aria-current"))).toEqual([
    "page",
    null,
    null,
    null,
  ]);
  expect(tree()?.closest("aside")?.getAttribute("aria-label")).toBe(
    "Navigation",
  );
  expect(tree()?.querySelector("p")?.textContent).toBe("Saved");
  expect(
    document.querySelectorAll("nav[aria-label='Saved folders']"),
  ).toHaveLength(1);
  expect(document.querySelector("h1")?.textContent).toBe("Saved");
});

it("lists every item under All saved, with its folder and the removed one named", async () => {
  await show();
  expect(text(".sv-list .sv-text")).toEqual([
    "Q4 reviewFolder · 2 saved",
    "To readFolder · 1 saved",
    "SalesMetric",
    "Sales overviewPage",
    "Moved or removedgone.html is no longer in the catalog.",
  ]);
  expect(text(".sv-where")).toEqual(["Board pack", "Q4 review"]);
  const link = document.querySelector<HTMLAnchorElement>(
    ".sv-list a.font-medium[href^='/catalog']",
  );
  expect(link?.getAttribute("href")).toBe("/catalog/metrics/shop/sales");
});

it("opens the folder in the URL: its name, count line, sub-folders and items", async () => {
  await show("/saved?folder=f1");
  expect(document.querySelector("h1")?.textContent).toBe("Q4 review");
  expect(document.querySelector(".page-note")?.textContent).toBe(
    "2 saved · 1 folder inside",
  );
  expect(text(".sv-list .sv-text")).toEqual([
    "Board packFolder · 1 saved",
    "Sales overviewPage",
  ]);
  const open = tree()?.querySelector("[aria-current=page]");
  expect(open?.textContent).toContain("Q4 review");
  expect(open?.getAttribute("href")).toBe("/saved?folder=f1");
});

it("opens a nested folder's parents in the tree and marks it, with no breadcrumb or picker", async () => {
  await show("/saved?folder=f2");
  const links = [...(tree()?.querySelectorAll("a") ?? [])];
  expect(links.map((each) => each.getAttribute("href"))).toContain(
    "/saved?folder=f2",
  );
  expect(tree()?.querySelector("[aria-current=page]")?.textContent).toContain(
    "Board pack",
  );
  expect(document.querySelector("nav[aria-label=Breadcrumb]")).toBeNull();
  expect(document.querySelector("button.sv-pick")).toBeNull();
});

it("changes the URL when a folder is chosen in the tree", async () => {
  const { router } = await show();
  await click(tree()?.querySelector("a[href='/saved?folder=f3']"));
  expect(router.state.location.search).toEqual({ folder: "f3" });
  expect(document.querySelector("h1")?.textContent).toBe("To read");
  await click(tree()?.querySelector("a[href='/saved']"));
  expect(router.state.location.search).toEqual({});
});

it("has the tree in the menu drawer on a phone", async () => {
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
  const inDrawer = drawer.querySelector("nav[aria-label='Saved folders']");
  expect(inDrawer?.querySelector("[aria-current=page]")?.textContent).toContain(
    "To read",
  );
});

it("shows no Saved folders on another page", async () => {
  await openAt("/catalog", (client) => {
    seedSaved(client);
  });
  expect(document.querySelector("nav[aria-label='Saved folders']")).toBeNull();
});

it("says how to fill an empty folder", async () => {
  await show("/saved?folder=f3", {
    ...SAVED,
    items: [],
    folders: SAVED.folders.map((each) => ({ ...each, count: 0 })),
  });
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "Nothing in To read yet",
  );
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "Press Save",
  );
});

it("says a folder is gone when the URL names one that is not", async () => {
  await show("/saved?folder=nope");
  expect(document.querySelector("h1")?.textContent).toBe("Folder not found");
});

it("says while it loads", async () => {
  await openAt("/saved");
  expect(document.querySelector("[data-loading]")?.textContent).toContain(
    "your saved items",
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

it("moves an item to another folder, and Undo moves it back", async () => {
  const put = vi.spyOn(api, "PUT").mockResolvedValue(
    answer(200, {
      changed: true,
      kind: "metric",
      target: "shop.sales",
      folder_id: "f3",
    }),
  );
  await show();
  await click(menuFor("Sales"));
  expect(popButton("Remove from Saved")).toBeDefined();
  await click(popButton("To read"));
  expect(put).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    body: { kind: "metric", target: "shop.sales", folder_id: "f3" },
  });
  expect(document.querySelector(".saved-undo")?.textContent).toContain(
    "Moved Sales to To read",
  );
  await click(document.querySelector(".saved-undo button"));
  expect(put).toHaveBeenLastCalledWith("/api/v1/me/saved/items", {
    body: { kind: "metric", target: "shop.sales", folder_id: "f2" },
  });
});

it("removes an item, and Undo files it back in its folder", async () => {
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
  await click(popButton("Remove from Saved"));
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

it("removes a target that moved or was removed", async () => {
  const del = vi
    .spyOn(api, "DELETE")
    .mockResolvedValue(answer(200, { removed: true }));
  await show();
  await click(
    [...document.querySelectorAll<HTMLButtonElement>(".sv-row button")].find(
      (each) => each.textContent === "Remove",
    ),
  );
  expect(del).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    params: { query: { kind: "report", target: "gone.html" } },
  });
});

it("shows the refusal when a move is refused", async () => {
  vi.spyOn(api, "PUT").mockRejectedValue(
    new ApiError(404, "saved.folder_unavailable", "That folder is gone."),
  );
  await show();
  await click(menuFor("Sales"));
  await click(popButton("To read"));
  expect(document.querySelector(".pop [role=alert]")?.textContent).toBe(
    "That folder is gone.",
  );
});

it("deletes the open folder, goes to its parent, and Undo restores it", async () => {
  const undo = {
    folder: { id: "f2", name: "Board pack", parent_id: "f1", position: 0 },
    folder_ids: ["f2"],
    items: [{ kind: "metric", target: "shop.sales" }],
  };
  const del = vi
    .spyOn(api, "DELETE")
    .mockResolvedValue(answer(200, { removed: true, undo }));
  const post = vi.spyOn(api, "POST").mockResolvedValue(
    answer(200, {
      restored: true,
      previous_id: "f2",
      folder: {
        id: "f8",
        name: "Board pack",
        parent_id: "f1",
        position: 0,
        count: 1,
      },
    }),
  );
  const { router } = await show("/saved?folder=f2");
  await click(menuFor("Board pack"));
  expect(popButton("Delete folder")?.textContent).toContain(
    "Its 1 saved items move to Q4 review",
  );
  await click(popButton("Delete folder"));
  expect(del).toHaveBeenCalledWith("/api/v1/me/saved/folders/{id}", {
    params: { path: { id: "f2" } },
  });
  expect(router.state.location.search).toEqual({ folder: "f1" });
  expect(document.querySelector(".saved-undo")?.textContent).toContain(
    "Deleted Board pack",
  );
  await click(document.querySelector(".saved-undo button"));
  expect(post).toHaveBeenCalledWith("/api/v1/me/saved/folders/restore", {
    body: { undo },
  });
  expect(router.state.location.search).toEqual({ folder: "f8" });
});

it("keeps the person where they went when a deleted folder comes back under a new id", async () => {
  const undo = {
    folder: { id: "f2", name: "Board pack", parent_id: "f1", position: 0 },
    folder_ids: ["f2"],
    items: [],
  };
  vi.spyOn(api, "DELETE").mockResolvedValue(
    answer(200, { removed: true, undo }),
  );
  vi.spyOn(api, "POST").mockResolvedValue(
    answer(200, {
      restored: true,
      previous_id: "f2",
      folder: {
        id: "f8",
        name: "Board pack",
        parent_id: "f1",
        position: 0,
        count: 0,
      },
    }),
  );
  const { router } = await show("/saved?folder=f2");
  await click(menuFor("Board pack"));
  await click(popButton("Delete folder"));
  await act(async () => {
    await router.navigate({ to: "/saved", search: { folder: "f3" } });
  });
  await click(document.querySelector(".saved-undo button"));
  expect(router.state.location.search).toEqual({ folder: "f3" });
});

it("renames the open folder", async () => {
  const patch = vi
    .spyOn(api, "PATCH")
    .mockResolvedValue(answer(200, { ...SAVED.folders[2], name: "Later" }));
  await show("/saved?folder=f3");
  await click(menuFor("To read"));
  const field = document.querySelector<HTMLInputElement>(".pop input");
  if (field === null) throw new Error("no name field");
  expect(field.value).toBe("To read");
  type(field, " Later ");
  await click(popButton("Rename"));
  expect(patch).toHaveBeenCalledWith("/api/v1/me/saved/folders/{id}", {
    params: { path: { id: "f3" } },
    body: { name: "Later" },
  });
});

it("shows the refusal when a folder name is taken", async () => {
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
    [...document.querySelectorAll("button")].find(
      (each) => each.textContent === "New folder",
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

it("makes a folder inside the open one and opens it", async () => {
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
      (each) => each.textContent === "New folder inside",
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

it("will not make a folder inside one that is three deep", async () => {
  const deep = {
    ...SAVED,
    folders: [
      ...SAVED.folders,
      { id: "f4", name: "Third", parent_id: "f2", position: 0, count: 0 },
    ],
  };
  await show("/saved?folder=f4", deep);
  const inside = [...document.querySelectorAll("button")].find(
    (each) => each.textContent === "New folder inside",
  );
  expect(inside?.disabled).toBe(true);
  expect(inside?.title).toBe("Folders go three deep");
});

it("lists the pins under Pinned, with the removed one named", async () => {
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
        kind: "report",
        target: "gone.html",
        position: 1,
        label: "gone.html",
        href: null,
        state: "moved_or_removed",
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
    "SalesMetric",
    "Moved or removedgone.html is no longer in the catalog.",
  ]);
  expect(document.querySelector(".sv-more")).toBeNull();
});

it("says in the sidebar while the folders load", async () => {
  await openAt("/saved");
  expect(tree()?.textContent).toContain("Loading folders");
});

it("says in the sidebar when the folders could not load", async () => {
  await openAt("/saved", (client: QueryClient) => {
    client
      .getQueryCache()
      .build(client, { queryKey: savedQuery.queryKey })
      .setState({
        status: "error",
        error: new ApiError(500, "internal", "Saved is down."),
      });
  });
  expect(tree()?.textContent).toContain("The folders could not load.");
});

it("shows only All saved and Pinned in the sidebar before any folder exists", async () => {
  await show("/saved", { folders: [], items: [], pinned_count: 0 });
  expect(
    [...(tree()?.querySelectorAll("a") ?? [])].map((each) => each.textContent),
  ).toEqual(["All saved0", "Pinned0"]);
});

const LONE = {
  ...SAVED,
  items: [],
  folders: [
    { id: "f1", name: "Q4 review", parent_id: null, position: 0, count: 0 },
    { id: "f2", name: "Board pack", parent_id: "f1", position: 0, count: 0 },
  ],
};

it("keeps a folder with one sub-folder and no items its own row, in the body font", async () => {
  await show("/saved", LONE);
  const rows = [...(tree()?.querySelectorAll("[role=treeitem]") ?? [])];
  expect(rows.map((each) => each.getAttribute("data-path"))).toEqual(["f1"]);
  const name = rows[0]?.querySelector("a span.truncate");
  expect(name?.textContent).toBe("Q4 review");
  expect(name?.classList.contains("font-mono")).toBe(false);
});

it("shows the top-level folders at the root, with a count line", async () => {
  await show("/saved", LONE);
  expect(document.querySelector(".page-note")?.textContent).toBe(
    "0 saved in 2 folders",
  );
  expect(text(".sv-list .sv-text")).toEqual(["Q4 reviewFolder · 0 saved"]);
  expect(document.querySelector("[data-empty-state]")).toBeNull();
});

it("says how to fill the root without a folder to pick", async () => {
  await show("/saved", { ...SAVED, items: [], folders: [] });
  const empty = document.querySelector("[data-empty-state]")?.textContent;
  expect(empty).toContain("Only you see what you save.");
  expect(empty).toMatch(/Press Save on a metric, a page or a dataset\.$/u);
  expect(empty).not.toContain("pick this folder");
  expect(document.querySelector(".page-note")).toBeNull();
});

it("shows no count line on an empty folder", async () => {
  await show("/saved?folder=f3", {
    ...SAVED,
    items: [],
    folders: SAVED.folders.map((each) => ({ ...each, count: 0 })),
  });
  expect(document.querySelector(".page-note")).toBeNull();
});
