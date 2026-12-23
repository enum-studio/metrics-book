import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { navIcon } from "../nav-icons";
import { flat, input } from "../nav-contract/fixture";
import { navObject } from "../nav-contract/nav-object";
import type { NavObject } from "../nav-contract/types";
import type { NavHost, NavLinkProps } from "./host";
import { Top } from "./top";

/* `top` draws from the object and the host alone, as `side` does. */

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

const mb: NavHost = {
  Link,
  fold: () => undefined,
  team: () => undefined,
  dark: false,
  icon: navIcon,
  Select: ({ children, value, onChange }) => (
    <select value={value} onChange={onChange}>
      {children}
    </select>
  ),
  NewSection: ({ label }) => <button type="button">{label}</button>,
};

function draw(nav: NavObject) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(<Top nav={nav} mb={mb} end={<span data-end />} />);
  });
}
const drawn = () =>
  [...document.querySelectorAll("a")].map((link) => link.dataset["to"]);

describe("the template top", () => {
  it("draws the entries of the object, by id, and no other link", () => {
    const nav = navObject(input({ team: "supply", place: "top" }));
    draw(nav);
    const ids = new Set(flat(nav.entries).map(({ id }) => id));
    const links = drawn().filter(
      (to) => !["home", "search", "alerts"].includes(to ?? ""),
    );
    expect(links.filter((to) => !ids.has(to ?? ""))).toEqual([]);
    expect(links).toContain("page:products/stock");
    expect(links).toContain("resource:metrics");
    expect(document.querySelector("[data-end]")).not.toBeNull();
  });

  it("opens each group from a button that names it", () => {
    const nav = navObject(input({ team: "supply", place: "top" }));
    draw(nav);
    for (const group of nav.entries.filter(({ kind }) => kind === "group")) {
      const button = [...document.querySelectorAll("button")].find(
        (each) => each.textContent === group.label,
      );
      const menu = document.getElementById(
        button?.getAttribute("popovertarget") ?? "",
      );
      expect(menu?.getAttribute("popover"), group.label).toBe("auto");
    }
  });

  it("draws the brand and the end alone for an empty object", () => {
    const nav = navObject(input({ place: "top" }));
    draw({ ...nav, entries: [], tools: [], teams: [], own_space: undefined });
    expect(drawn()).toEqual(["home"]);
    expect(document.querySelector("button")).toBeNull();
  });
});
