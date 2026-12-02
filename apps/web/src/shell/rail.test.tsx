import { afterEach, expect, it } from "vitest";
import { close, openAt } from "../pages/test-open";

afterEach(() => {
  close();
  localStorage.clear();
});

const sidebar = () =>
  document.querySelector<HTMLElement>('aside[aria-label="Navigation"]');

it("shows only the parent in the rail, with the head and search at the rail's size", async () => {
  localStorage.setItem("mb-nav-collapsed", "1");
  await openAt("/catalog/models?path=models/staging");
  const aside = sidebar();
  expect(aside?.hasAttribute("data-compact")).toBe(true);
  // No nested block: the folder tree stays out of the rail.
  expect(aside?.querySelector("[role=tree]")).toBeNull();
  expect(aside?.querySelector('nav[aria-label="Folders"]')).toBeNull();
  // The parent's icon is current while a folder is open.
  expect(
    aside
      ?.querySelector('a[aria-label="dbt models"]')
      ?.getAttribute("aria-current"),
  ).toBe("page");
  // Logo, bell, expand and search stack at the rail's size and never shrink.
  for (const label of [
    "Acme home",
    "Alerts",
    "Expand the navigation",
    "Search",
  ])
    expect(
      aside
        ?.querySelector(`[aria-label^="${label}"]`)
        ?.classList.contains("rail-head"),
      label,
    ).toBe(true);
});

it("keeps search a field that never shrinks in the open column", async () => {
  localStorage.setItem("mb-nav-collapsed", "0");
  await openAt("/catalog/models");
  const search = sidebar()?.querySelector('a[href="/search"]');
  expect(sidebar()?.hasAttribute("data-compact")).toBe(false);
  expect(search?.classList.contains("nav-search")).toBe(true);
});

it("shows a folded group's pages in the rail and keeps the fold for the open column", async () => {
  const folded = "mb-page-rail:group:person:viewer:Management";
  localStorage.setItem(folded, "closed");
  localStorage.setItem("mb-nav-collapsed", "1");
  await openAt("/catalog");
  const pages = () =>
    sidebar()?.querySelector<HTMLElement>('nav[aria-label="Pages"]');
  // The rail: every destination, a line between groups, no fold buttons.
  expect(
    pages()?.querySelector('a[href="/pages/sales/overview"]'),
  ).not.toBeNull();
  expect(pages()?.querySelector("button[aria-expanded]")).toBeNull();
  const groups = [...(pages()?.querySelectorAll("section") ?? [])];
  expect(groups[0]?.classList.contains("border-t")).toBe(false);
  expect(groups[1]?.classList.contains("border-t")).toBe(true);
  expect(localStorage.getItem(folded)).toBe("closed");
  close();
  // The open column folds the group again.
  localStorage.setItem("mb-nav-collapsed", "0");
  await openAt("/catalog");
  expect(pages()?.querySelector('a[href="/pages/sales/overview"]')).toBeNull();
  expect(
    pages()
      ?.querySelector('section[aria-label="Management"] button')
      ?.getAttribute("aria-expanded"),
  ).toBe("false");
});

it("shows every resource in the rail under a line, though Resources is folded in the open column", async () => {
  localStorage.setItem("mb-page-rail:resources", "closed");
  localStorage.setItem("mb-nav-collapsed", "1");
  await openAt("/catalog");
  const main = () =>
    sidebar()?.querySelector<HTMLElement>('nav[aria-label="Main"]');
  expect(main()?.querySelector("button")).toBeNull();
  expect(main()?.classList.contains("border-t")).toBe(true);
  expect(main()?.querySelector('a[href="/catalog/models"]')).not.toBeNull();
  expect(localStorage.getItem("mb-page-rail:resources")).toBe("closed");
  close();
  localStorage.setItem("mb-nav-collapsed", "0");
  await openAt("/catalog");
  expect(main()?.querySelector('a[href="/catalog/models"]')).toBeNull();
  expect(main()?.querySelector("button")?.getAttribute("aria-expanded")).toBe(
    "false",
  );
});
