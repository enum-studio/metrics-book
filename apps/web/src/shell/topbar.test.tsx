import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { inboxCountQuery, inboxQuery } from "../inbox/data";
import { shellQuery } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";

afterEach(() => {
  close();
  document.documentElement.removeAttribute("data-section-page");
});

const header = () => document.querySelector("header");
const section = () => header()?.querySelector("[data-topbar-section]");

it("names the section in the top bar and lets its own page's heading step aside", async () => {
  await openAt("/inbox", (client) => {
    client.setQueryData(inboxCountQuery().queryKey, { unread_count: 1 });
    client.setQueryData(inboxQuery().queryKey, {
      notifications: [],
      unread_count: 1,
      next_cursor: null,
    });
  });
  expect(section()?.textContent).toBe("Alerts");
  expect(section()?.getAttribute("href")).toBe("/inbox");
  expect(section()?.getAttribute("aria-current")).toBe("page");
  expect(document.documentElement.hasAttribute("data-section-page")).toBe(true);
  // The heading stays in the page for screen readers and focus.
  expect(document.querySelector("main h1")?.textContent).toBe("Alerts");
  expect(
    header()?.querySelector("[data-alerts-bell]")?.getAttribute("aria-label"),
  ).toBe("Alerts, 1 unread");

  const more = header()?.querySelector<HTMLButtonElement>(
    "[data-topbar-action=more]",
  );
  act(() => more?.click());
  expect(
    [...document.querySelectorAll(".pop .opt-row")].map(
      (row) => row.textContent,
    ),
  ).toEqual(["Mark all read", "Alert rules", "Delivery"]);
});

it("links a detail page back to its section and keeps the page's heading", async () => {
  await openAt("/settings/following");
  expect(section()?.textContent).toBe("Settings");
  expect(section()?.getAttribute("href")).toBe("/settings");
  expect(section()?.hasAttribute("aria-current")).toBe(false);
  expect(document.documentElement.hasAttribute("data-section-page")).toBe(
    false,
  );
});

it("names the Metrics Book on its guides, which are project pages", async () => {
  await openAt("/pages/book/names", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      groups: [
        ...SHELL.groups,
        {
          name: "Metrics Book",
          book: true,
          pages: [
            {
              path: "book/names",
              title: "Reading a metric's name",
              kind: "guide",
              subpages: [],
              badge: null,
              icon: null,
            },
          ],
        },
      ],
    });
  });
  // "Guides / Reading a metric's name": the section links to Guides' front page.
  expect(section()?.textContent).toBe("Guides");
  expect(section()?.getAttribute("href")).toBe("/guides");
  expect(section()?.hasAttribute("aria-current")).toBe(false);
  const title = header()?.querySelector("[data-topbar-title]");
  expect(title?.textContent).toBe("Reading a metric's name");
  expect(title?.getAttribute("aria-current")).toBe("page");
});

it("names Guides alone on Guides' front page and on the book", async () => {
  await openAt("/guides");
  expect(section()?.textContent).toBe("Guides");
  expect(section()?.getAttribute("aria-current")).toBe("page");
  expect(header()?.querySelector("[data-topbar-title]")).toBeNull();
  close();
  await openAt("/book");
  expect(section()?.textContent).toBe("Guides");
  expect(section()?.hasAttribute("aria-current")).toBe(false);
});

it("names no section on another project page", async () => {
  await openAt("/pages/sales/overview");
  expect(section()).toBeNull();
});

it("opens the drawer with the focus on itself and a full-height search", async () => {
  await openAt("/catalog/terms");
  const open = header()?.querySelector<HTMLButtonElement>(
    "button[aria-label='Open the navigation']",
  );
  const drawer = header()?.querySelector("dialog");
  if (!open || !drawer) throw new Error("no drawer");
  // jsdom does not implement the native dialog.
  Object.defineProperty(drawer, "showModal", {
    value: () => {
      drawer.setAttribute("open", "");
    },
  });
  act(() => {
    open.click();
  });
  // The menu itself holds the focus: on the logo, its first link, a phone draws a frame.
  expect(document.activeElement).toBe(drawer);
  const search = document.querySelector("dialog a[href='/search']");
  expect(search?.classList.contains("drawer-search")).toBe(true);
  expect(
    document
      .querySelector("aside a[href='/search']")
      ?.classList.contains("drawer-search"),
  ).toBe(false);
});
