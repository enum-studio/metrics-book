import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { navIcon } from "../nav-icons";
import { count, flat, FOLDERED, input } from "../nav-contract/fixture";
import { folderId } from "../nav-contract/folders";
import { navObject } from "../nav-contract/nav-object";
import type { NavEntry, NavObject } from "../nav-contract/types";
import type { NavHost, NavLinkProps } from "./host";
import { Side } from "./side";

/*
 * `side` draws from the object and the host alone: here it has no router, no
 * query client and no api behind it.
 */

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

function Link({ to, ...props }: NavLinkProps) {
  return (
    <a
      {...props}
      data-to={to === "home" ? "home" : to.id}
      href={to === "home" ? "/" : to.href}
    />
  );
}

const fold = vi.fn();
const mb: NavHost = {
  Link,
  fold,
  team: () => undefined,
  dark: false,
  icon: navIcon,
  Select: ({ children, className, value, onChange }) => (
    <select className={className} value={value} onChange={onChange}>
      {children}
    </select>
  ),
  NewSection: ({ label }) => <button type="button">{label}</button>,
};

function draw(nav: NavObject, panel: ReactNode = <p>panel</p>) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(<Side nav={nav} mb={mb} edge={null} panel={panel} />);
  });
}
const links = () =>
  [...document.querySelectorAll("a")].map((link) => link.dataset["to"]);

const counts = {
  "page:products/stock": count(12, "products low on stock"),
  "app:purchasing/orders": count(3, "orders to approve"),
  alerts: count(2, "Alerts, 2 unread"),
};

describe("the template side", () => {
  it("writes an entry's note at the end of its row, also where only icons show", () => {
    for (const compact of [false, true]) {
      const nav = navObject(input({ team: "supply", compact }));
      const noted: NavObject = {
        ...nav,
        entries: nav.entries.map((group) => ({
          ...group,
          ...(group.entries && {
            entries: group.entries.map((entry) =>
              entry.kind === "app" ? { ...entry, note: "Paused" } : entry,
            ),
          }),
        })),
      };
      draw(noted);
      const row = document.querySelector<HTMLElement>(
        '[data-to="app:purchasing/orders"]',
      );
      expect(row?.lastElementChild?.textContent).toBe("Paused");
      expect(row?.title).toBe(
        compact ? "Purchase orders, Paused" : "Purchase orders",
      );
      // A long name is cut, so the arrow of its sub pages keeps its line.
      expect(row?.className).toContain("min-w-0");
      act(() => root?.unmount());
      document.body.replaceChildren();
    }
  });

  it("draws the entries of the object, by id, and no other link", () => {
    const nav = navObject(input({ team: "supply", counts }));
    draw(nav);
    const ids = new Set(flat(nav.entries).map(({ id }) => id));
    const drawn = links().filter(
      (to) => !["home", "search", "alerts"].includes(to ?? ""),
    );
    expect(drawn.filter((to) => !ids.has(to ?? ""))).toEqual([]);
    expect(drawn).toContain("page:products/stock");
    expect(drawn).toContain("app:purchasing/orders");
    expect(drawn).toContain("resource:metrics");
    // Guides' own tree belongs to its screens, not to this column.
    expect(drawn.filter((to) => to?.startsWith("guide:"))).toEqual([]);
  });

  it("gives a count its words", () => {
    draw(navObject(input({ team: "supply", counts })));
    expect(
      document.querySelector('[data-to="app:purchasing/orders"]')?.textContent,
    ).toBe("Purchase orders3orders to approve");
    expect(
      document.querySelector('[data-to="alerts"]')?.getAttribute("aria-label"),
    ).toBe("Alerts, 2 unread");
  });

  it("asks the host to fold by id", () => {
    draw(navObject(input({ team: "supply" })));
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Show pages of Stock"]',
        )
        ?.click();
    });
    expect(fold).toHaveBeenCalledWith("page:products/stock", true);
  });

  it("draws a kind of entry it has never heard of", () => {
    const nav = navObject(input());
    const later = {
      id: "core:later",
      kind: "later",
      label: "Added later",
      href: "/later",
    } as unknown as NavEntry;
    draw({ ...nav, entries: [...nav.entries, later] });
    expect(links()).toContain("core:later");
  });

  it("puts the host's panel in place of the entries when asked", () => {
    draw(navObject(input({ path: "/settings" })));
    expect(document.body.textContent).toContain("panel");
    expect(links().filter((to) => to !== "home")).toEqual(["alerts"]);
  });

  describe("with folders", () => {
    const given = {
      shell: FOLDERED,
      team: "supply",
      path: "/pages/orders/late",
      counts,
    };
    const folder = (name: string) =>
      document.querySelector<HTMLButtonElement>(
        `button[title="${name}"][aria-expanded]`,
      );

    it("draws the pages of the open one alone, under its button, in the group's order", () => {
      draw(navObject(input(given)));
      expect(links().filter((to) => /^(?:page|app):/u.test(to ?? ""))).toEqual([
        "page:front",
        "page:orders/late",
        "page:orders/new",
      ]);
      const orders = folder("Orders");
      const list = document.getElementById(
        orders?.getAttribute("aria-controls") ?? "",
      );
      expect(orders?.getAttribute("aria-expanded")).toBe("true");
      expect(list?.querySelectorAll("a")).toHaveLength(2);
      expect(folder("Suppliers")?.getAttribute("aria-expanded")).toBe("false");
    });

    it("says what a folded one holds: the open page, and that something has a number", () => {
      const orders = folderId("Supply", "Orders");
      const folds = { [orders]: "closed:page:orders/late" };
      draw(navObject(input({ ...given, folds })));
      expect(folder("Orders")?.getAttribute("aria-current")).toBe("true");
      expect(folder("Orders")?.querySelector("[data-folder-dot]")).toBeNull();
      expect(folder("Suppliers")?.hasAttribute("aria-current")).toBe(false);
      expect(
        folder("Suppliers")?.querySelector("[data-folder-dot] + .sr-only")
          ?.textContent,
      ).toBe("Numbers inside");
    });

    it.each([false, true])(
      "asks the host to open one by id, compact: %s",
      (compact) => {
        draw(navObject(input({ ...given, compact })));
        act(() => folder("Suppliers")?.click());
        expect(fold).toHaveBeenLastCalledWith(
          folderId("Supply", "Suppliers"),
          true,
        );
        expect(links()).not.toContain("page:products/stock");
      },
    );
  });

  it("draws what was opened last between the person's space and the groups", () => {
    const recent = [{ target: "orders/late", label: "Late orders" }];
    draw(navObject(input({ recent })));
    const named = [...document.querySelectorAll("nav")].map((nav) =>
      nav.getAttribute("aria-label"),
    );
    expect(named).toEqual(["Your space", "Recent", "Pages", "Main"]);
    expect(links().filter((to) => to === "recent:orders/late")).toHaveLength(1);
  });

  it("has no headings, tabs or team words in the narrow column", () => {
    draw(navObject(input({ team: "supply", compact: true })));
    expect(document.querySelector("button[aria-expanded]")).toBeNull();
    expect(document.querySelector(".team-label")).toBeNull();
    expect(links()).toContain("page:products/stock");
    expect(links()).not.toContain("page:products/stock/late");
  });
});
