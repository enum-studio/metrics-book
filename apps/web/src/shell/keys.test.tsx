import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { close, openAt } from "../pages/test-open";
import { press, useDialogs } from "./dialog-test";

useDialogs();
afterEach(() => {
  close();
  localStorage.removeItem("mb-nav-collapsed");
});

const shortcuts = () => {
  const found = [...document.querySelectorAll("dialog")].find(
    (dialog) =>
      dialog.querySelector("h2")?.textContent === "Keyboard shortcuts" ||
      dialog.classList.contains("keys-dialog"),
  );
  if (found === undefined) throw new Error("no shortcuts dialog");
  return found;
};
const hint = () => document.querySelector(".key-chord");

async function keys(...pressed: string[]) {
  await act(async () => {
    for (const key of pressed) press(key);
    await Promise.resolve();
  });
}

it("goes to a fixed place with g then a letter, and shows the hint while it waits", async () => {
  const { router } = await openAt("/pages/sales/overview");
  await keys("g");
  expect(hint()?.textContent).toBe("Gthen a page key");
  await act(async () => {
    press("c");
    await router.load();
  });
  expect(hint()).toBeNull();
  expect(router.state.location.pathname).toBe("/catalog");
  await act(async () => {
    press("g");
    press("h");
    await router.load();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  await act(async () => {
    press("g");
    press("i");
    await router.load();
  });
  expect(router.state.location.pathname).toBe("/inbox");
});

it("lets the hint go after a second and a half", async () => {
  await openAt("/catalog");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  await keys("g");
  expect(hint()).not.toBeNull();
  act(() => {
    vi.advanceTimersByTime(1500);
  });
  expect(hint()).toBeNull();
});

it("lists every shortcut in groups on ?", async () => {
  await openAt("/catalog");
  expect(shortcuts().open).toBe(false);
  await keys("?");
  const dialog = shortcuts();
  expect(dialog.open).toBe(true);
  expect(
    [...dialog.querySelectorAll("section")].map((section) =>
      section.getAttribute("aria-label"),
    ),
  ).toEqual([
    "General",
    "Go to",
    "On a metric, page or report",
    "On a dashboard",
  ]);
  const rows = [...dialog.querySelectorAll(".key-row")].map(
    (row) => row.textContent,
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      "Show these shortcuts?",
      "CatalogGthenC",
      "First dashboardGthenH",
      "Add a filterF",
      "Pin it to your home, or unpin itP",
      "Collapse or expand the sidebar[",
    ]),
  );
});

it("ignores every key but ⌘K while a person types in a field", async () => {
  const { router } = await openAt("/pages/sales/overview");
  const field = document.body.appendChild(document.createElement("input"));
  field.focus();
  const actions: unknown[] = [];
  const listen = (event: Event) => {
    if (event instanceof CustomEvent) actions.push(event.detail);
  };
  window.addEventListener("mb:filter-command", listen);
  try {
    await act(async () => {
      press("g", field);
      press("c", field);
      press("?", field);
      press("f", field);
      await router.load();
    });
    expect(router.state.location.pathname).toBe("/pages/sales/overview");
    expect(shortcuts().open).toBe(false);
    expect(actions).toEqual([]);
    act(() => {
      press("k", field, { ctrlKey: true });
    });
    expect(
      document.querySelector<HTMLDialogElement>(
        'dialog[aria-label="Search and commands"]',
      )?.open,
    ).toBe(true);
  } finally {
    window.removeEventListener("mb:filter-command", listen);
  }
});

it("ignores shortcuts while a modal dialog is open", async () => {
  const { router } = await openAt("/catalog");
  const modal = document.body.appendChild(document.createElement("div"));
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  await act(async () => {
    press("?");
    press("g");
    press("r");
    await router.load();
  });
  expect(shortcuts().open).toBe(false);
  expect(router.state.location.pathname).toBe("/catalog");
});

it("sends f and c to a dashboard's filter bar, and nowhere else", async () => {
  const actions: unknown[] = [];
  const listen = (event: Event) => {
    if (event instanceof CustomEvent) actions.push(event.detail);
  };
  window.addEventListener("mb:filter-command", listen);
  try {
    await openAt("/pages/sales/overview");
    await keys("f", "c");
    expect(actions).toEqual([
      { action: "add-filter" },
      { action: "toggle-compare" },
    ]);
    close();
    actions.length = 0;
    await openAt("/pages/guides/how");
    await keys("f", "c");
    expect(actions).toEqual([]);
  } finally {
    window.removeEventListener("mb:filter-command", listen);
  }
});

it("leaves keys pressed inside an open popover panel to the panel", async () => {
  const actions: unknown[] = [];
  const listen = (event: Event) => {
    if (event instanceof CustomEvent) actions.push(event.detail);
  };
  window.addEventListener("mb:filter-command", listen);
  try {
    const { router } = await openAt("/pages/sales/overview");
    act(() => {
      document.querySelector<HTMLButtonElement>("[data-filter-add]")?.click();
    });
    const panel = document.querySelector<HTMLElement>(".pop");
    expect(panel?.getAttribute("role")).toBe("dialog");
    expect(panel?.contains(document.activeElement)).toBe(true);
    const inside = document.activeElement ?? panel;
    if (inside === null) throw new Error("no panel");
    await act(async () => {
      press("c", inside);
      press("g", inside);
      press("c", inside);
      await router.load();
    });
    expect(actions).toEqual([]);
    expect(hint()).toBeNull();
    expect(router.state.location.pathname).toBe("/pages/sales/overview");
  } finally {
    window.removeEventListener("mb:filter-command", listen);
  }
});

it("collapses and expands the sidebar with [ from laptop width", async () => {
  await openAt("/catalog");
  const toggle = () =>
    document.querySelector("aside[aria-label=Navigation] .side-toggle");
  expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
  await keys("[");
  // Below 1024px the column is a drawer, so [ does nothing.
  expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(min-width: 1024px)",
  }));
  await keys("[");
  expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
  expect(localStorage.getItem("mb-nav-collapsed")).toBe("1");
  await keys("[");
  expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
});

it("keeps / for the search page", async () => {
  const { router } = await openAt("/catalog");
  await act(async () => {
    press("/");
    await router.load();
  });
  expect(router.state.location.pathname).toBe("/search");
});

it("names each icon of the compact rail beside it, once", async () => {
  localStorage.setItem("mb-nav-collapsed", "1");
  await openAt("/catalog");
  const rail = document.querySelector("aside[aria-label=Navigation]");
  const catalog = rail?.querySelector(
    "nav[aria-label=Main] a[href='/catalog']",
  );
  const tip = rail?.querySelector<HTMLElement>(".rail-tip");
  expect(tip?.hidden).toBe(true);
  act(() => {
    catalog?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  });
  expect(tip?.hidden).toBe(false);
  expect(tip?.textContent).toBe("Catalog");
  // The browser's own tooltip would repeat it.
  expect(catalog?.hasAttribute("title")).toBe(false);
  act(() => {
    rail?.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
  });
  expect(tip?.hidden).toBe(true);
});
