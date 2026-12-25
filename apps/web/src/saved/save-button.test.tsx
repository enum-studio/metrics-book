import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { close, openAt } from "../pages/test-open";
import { meQuery } from "../shell/theme";
import { savedQuery, type SavedState } from "./queries";
import {
  answer,
  mockReads,
  seedSaved,
  seedState,
  settle,
  type,
} from "./test-saved";

afterEach(() => {
  vi.restoreAllMocks();
  close();
});

const PAGE_PATH = "/pages/sales/overview";
const NOT_SAVED: SavedState = {
  pinned: false,
  saved: false,
  folder_id: null,
};

// Save is the page's action: inline from 1024 px, in the top bar below it.
const button = () =>
  document.querySelector<HTMLButtonElement>(
    "[data-resource-meta] [data-page-actions] > button",
  );
const topBarSave = () =>
  document.querySelector<HTMLButtonElement>("[data-topbar-action=save]");
const pop = () => document.querySelector<HTMLElement>(".pop");
const row = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".pop button")].find(
    (each) => each.textContent.includes(text),
  );
const open = async (state = NOT_SAVED) => {
  mockReads(state);
  await openAt(PAGE_PATH, (client) => {
    seedState(client, "page", "sales/overview", state);
    seedSaved(client);
  });
};
const click = async (element: HTMLElement | undefined) => {
  if (element === undefined) throw new Error("nothing to click");
  act(() => {
    element.click();
  });
  await settle();
};
const notice = () => document.querySelector(".saved-undo")?.textContent ?? "";

it.each([
  [NOT_SAVED, "Save"],
  [{ pinned: false, saved: true, folder_id: "f1" }, "Saved"],
  [{ pinned: true, saved: true, folder_id: "f1" }, "Pinned"],
])("reads %j as %s", async (state, word) => {
  await open(state);
  expect(button()?.textContent).toBe(word);
  expect(button()?.getAttribute("aria-keyshortcuts")).toBe("P");
  expect(button()?.getAttribute("aria-pressed")).toBe(String(word !== "Save"));
  expect(topBarSave()?.getAttribute("aria-label")).toBe(word);
  expect(topBarSave()?.getAttribute("aria-pressed")).toBe(
    String(word !== "Save"),
  );
});

it("shows one Save button, through the page's actions", async () => {
  await open();
  const saves = [
    ...document.querySelectorAll<HTMLButtonElement>(
      "[data-resource-meta] button",
    ),
  ].filter((each) => each.textContent === "Save");
  expect(saves).toEqual([button()]);
});

it("opens the folders from the top bar's Save icon on a narrow screen", async () => {
  await open({ pinned: false, saved: true, folder_id: "f2" });
  await click(topBarSave() ?? undefined);
  expect(topBarSave()?.getAttribute("aria-expanded")).toBe("true");
  expect(
    [...document.querySelectorAll<HTMLElement>(".pop .sv-opt")].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Q4 review", "Board pack", "To read"]);
});

it("shows nothing to anyone but a person", async () => {
  await openAt(PAGE_PATH, (client) => {
    seedState(client, "page", "sales/overview", NOT_SAVED);
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
  });
  expect(document.querySelector("[data-resource-meta]")).toBeNull();
  expect(button()).toBeNull();
});

it("lists the folders nested, with the one it sits in marked", async () => {
  await open({ pinned: false, saved: true, folder_id: "f2" });
  await click(button() ?? undefined);
  const folders = [...document.querySelectorAll<HTMLElement>(".pop .sv-opt")];
  expect(folders.map((each) => each.textContent)).toEqual([
    "Q4 review",
    "Board pack",
    "To read",
  ]);
  expect(folders.map((each) => each.dataset.depth)).toEqual(["0", "1", "0"]);
  expect(folders.map((each) => each.getAttribute("aria-pressed"))).toEqual([
    "false",
    "true",
    "false",
  ]);
  expect(row("Remove from Board pack")).toBeDefined();
  expect(
    document.querySelector(".pop a[href='/saved?folder=f2']"),
  ).not.toBeNull();
});

it("pins, says so with Undo, and Undo unpins", async () => {
  const post = vi
    .spyOn(api, "POST")
    .mockResolvedValue(answer(200, { changed: true, count: 1, revision: "r" }));
  const del = vi
    .spyOn(api, "DELETE")
    .mockResolvedValue(answer(200, { changed: true, count: 0, revision: "r" }));
  await open();
  await click(button() ?? undefined);
  await click(row("Pinned"));
  expect(post).toHaveBeenCalledWith("/api/v1/me/pins", {
    body: { kind: "page", target: "sales/overview" },
  });
  expect(notice()).toContain("Pinned Sales overview to your home");
  await click(
    document.querySelector<HTMLElement>(".saved-undo button") ?? undefined,
  );
  expect(del).toHaveBeenCalledWith("/api/v1/me/pins", {
    params: { query: { kind: "page", target: "sales/overview" } },
  });
  expect(notice()).toBe("");
});

it("files in a folder, and Undo removes what was not saved before", async () => {
  const put = vi.spyOn(api, "PUT").mockResolvedValue(
    answer(200, {
      changed: true,
      kind: "page",
      target: "sales/overview",
      folder_id: "f3",
    }),
  );
  const del = vi
    .spyOn(api, "DELETE")
    .mockResolvedValue(answer(200, { removed: true }));
  await open();
  await click(button() ?? undefined);
  await click(row("To read"));
  expect(put).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    body: { kind: "page", target: "sales/overview", folder_id: "f3" },
  });
  expect(pop()).toBeNull();
  expect(notice()).toContain("Saved Sales overview in To read");
  await click(
    document.querySelector<HTMLElement>(".saved-undo button") ?? undefined,
  );
  expect(del).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    params: { query: { kind: "page", target: "sales/overview" } },
  });
});

it("moves between folders, and Undo moves it back", async () => {
  const put = vi.spyOn(api, "PUT").mockResolvedValue(
    answer(200, {
      changed: true,
      kind: "page",
      target: "sales/overview",
      folder_id: "f3",
    }),
  );
  await open({ pinned: false, saved: true, folder_id: "f1" });
  await click(button() ?? undefined);
  await click(row("To read"));
  await click(
    document.querySelector<HTMLElement>(".saved-undo button") ?? undefined,
  );
  expect(put).toHaveBeenLastCalledWith("/api/v1/me/saved/items", {
    body: { kind: "page", target: "sales/overview", folder_id: "f1" },
  });
});

it("makes a folder from the field and files the resource in it", async () => {
  const post = vi.spyOn(api, "POST").mockResolvedValue(
    answer(200, {
      id: "f9",
      name: "Launch",
      parent_id: null,
      position: 2,
      count: 0,
    }),
  );
  const put = vi.spyOn(api, "PUT").mockResolvedValue(
    answer(200, {
      changed: true,
      kind: "page",
      target: "sales/overview",
      folder_id: "f9",
    }),
  );
  await open();
  await click(button() ?? undefined);
  const field = document.querySelector<HTMLInputElement>(".pop input");
  if (field === null) throw new Error("no folder field");
  expect(field.maxLength).toBe(60);
  expect(
    document.querySelector<HTMLButtonElement>(".pop [type=submit]")?.disabled,
  ).toBe(true);
  type(field, " Launch ");
  await click(
    document.querySelector<HTMLElement>(".pop [type=submit]") ?? undefined,
  );
  expect(post).toHaveBeenCalledWith("/api/v1/me/saved/folders", {
    body: { name: "Launch", parent_id: null },
  });
  expect(put).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    body: { kind: "page", target: "sales/overview", folder_id: "f9" },
  });
  expect(notice()).toContain("Saved Sales overview in Launch");
});

it("removes from the folder and Undo files it back", async () => {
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
  await open({ pinned: false, saved: true, folder_id: "f1" });
  await click(button() ?? undefined);
  await click(row("Remove from Q4 review"));
  expect(del).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    params: { query: { kind: "page", target: "sales/overview" } },
  });
  expect(notice()).toContain("Removed Sales overview from Q4 review");
  await click(
    document.querySelector<HTMLElement>(".saved-undo button") ?? undefined,
  );
  expect(put).toHaveBeenCalledWith("/api/v1/me/saved/items", {
    body: { kind: "page", target: "sales/overview", folder_id: "f1" },
  });
});

it("shows the api's refusal with what would pass, and stays open", async () => {
  vi.spyOn(api, "PUT").mockRejectedValue(
    new ApiError(
      409,
      "saved.item_limit",
      "You have 500 saved items.",
      undefined,
      undefined,
      {
        field: "kind",
        value: 500,
        rule: "At most 500 saved items",
        suggestion: "Remove one first.",
      },
    ),
  );
  await open();
  await click(button() ?? undefined);
  await click(row("To read"));
  expect(pop()?.querySelector("[role=alert]")?.textContent).toBe(
    "You have 500 saved items. Remove one first.",
  );
  expect(pop()).not.toBeNull();
});

it("shows the api's refusal for a kind it does not save yet", async () => {
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(400, "invalid_input", "Sources cannot be pinned yet."),
  );
  await open();
  await click(button() ?? undefined);
  await click(row("Pinned"));
  expect(pop()?.querySelector("[role=alert]")?.textContent).toBe(
    "Sources cannot be pinned yet.",
  );
});

it("says while the folders load", async () => {
  vi.spyOn(api, "GET").mockReturnValue(new Promise(() => undefined) as never);
  await openAt(PAGE_PATH, (client) => {
    seedState(client, "page", "sales/overview", NOT_SAVED);
  });
  await click(button() ?? undefined);
  expect(pop()?.querySelector("[data-loading]")?.textContent).toContain(
    "your folders",
  );
});

it("says why the folders could not be read", async () => {
  vi.spyOn(api, "GET").mockRejectedValue(
    new ApiError(500, "internal", "Folders are down."),
  );
  await openAt(PAGE_PATH, (client) => {
    seedState(client, "page", "sales/overview", NOT_SAVED);
    client.setQueryDefaults(savedQuery.queryKey, { retry: false });
  });
  await click(button() ?? undefined);
  expect(pop()?.querySelector("[role=alert]")?.textContent).toBe(
    "Folders are down.",
  );
});

it("closes on Escape and returns focus to the button", async () => {
  await open();
  // Save stands in the box that a phone folds away, a dialog that is not open here.
  // pages/dashboard.css shows it, and jsdom, which loads no stylesheet of ours,
  // would call the button hidden. filter-actions-browser.test.ts has the real one.
  const shown = document.head.appendChild(document.createElement("style"));
  shown.textContent = "[data-strip-menu]:not([open]) { display: contents; }";
  const anchor = button();
  await click(anchor ?? undefined);
  expect(pop()).not.toBeNull();
  act(() => {
    pop()?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(pop()).toBeNull();
  expect(document.activeElement).toBe(anchor);
  shown.remove();
});

it("pins from the P key, and ignores P while typing", async () => {
  const post = vi
    .spyOn(api, "POST")
    .mockResolvedValue(answer(200, { changed: true, count: 1, revision: "r" }));
  await open();
  const input = document.body.appendChild(document.createElement("input"));
  input.focus();
  act(() => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "p", bubbles: true }),
    );
  });
  await settle();
  // The page's own visit for the home's Recent is the only post so far.
  expect(post).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith("/api/v1/me/recents", expect.anything());
  input.remove();
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await settle();
  expect(post).toHaveBeenCalledWith("/api/v1/me/pins", {
    body: { kind: "page", target: "sales/overview" },
  });
  expect(notice()).toContain("Pinned Sales overview");
});
