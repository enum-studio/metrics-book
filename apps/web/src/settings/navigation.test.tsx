import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { close, openAt } from "../pages/test-open";
import { meQuery } from "../shell/theme";

afterEach(() => {
  close();
  localStorage.removeItem("mb-nav-collapsed");
});

function links(selector: string) {
  return Array.from(
    document.querySelectorAll<HTMLAnchorElement>(`${selector} a`),
  );
}

it("links directly between personal and workspace settings in the demo", async () => {
  await import("./demo-screen");
  const { router } = await openAt("/settings/notifications", (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "Public demo",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
  });
  const selector = 'aside nav[aria-label="Settings sections"]';
  const desktop = links(selector);
  const picker = document.querySelector<HTMLSelectElement>(
    'select[aria-label="Settings page"]',
  );
  if (!picker) throw new Error("Missing the Settings page picker");
  expect([...picker.options].map((option) => option.value)).toEqual(
    desktop.map((link) => link.pathname),
  );
  expect(
    [...picker.querySelectorAll("optgroup")].map((group) => group.label),
  ).toEqual(["You", "Workspace"]);
  expect(picker.value).toBe("/settings/notifications");
  expect(
    desktop
      .filter((link) => link.getAttribute("aria-current") === "page")
      .map((link) => link.pathname),
  ).toEqual(["/settings/notifications"]);

  const people = desktop.find((link) => link.pathname === "/admin/people");
  if (!people) throw new Error("Missing People navigation");
  await act(async () => {
    people.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(router.state.location.pathname).toBe("/admin/people");
  expect(
    links(selector)
      .filter((link) => link.getAttribute("aria-current") === "page")
      .map((link) => link.pathname),
  ).toEqual(["/admin/people"]);
});

it("provides personal settings and conceals workspace administration for a viewer", async () => {
  localStorage.setItem("mb-nav-collapsed", "1");
  await openAt("/settings/following");
  const items = links('aside nav[aria-label="Settings sections"]');
  expect(items.map((link) => link.getAttribute("aria-label"))).toEqual([
    "Overview",
    "Notifications",
    "Alert rules",
    "My connected apps",
    "Following",
    "Quality",
  ]);
  expect(items.at(-2)?.getAttribute("aria-current")).toBe("page");
});

it("uses the existing admin capability to show workspace settings", async () => {
  await openAt("/settings", (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "admin",
      name: "Workspace admin",
      email: "admin@example.test",
      may_admin: true,
      access_version: "v1",
      theme: "light",
    });
  });
  expect(
    links('aside nav[aria-label="Settings sections"]')
      .filter((link) => link.pathname.startsWith("/admin/"))
      .map((link) => link.pathname),
  ).toEqual([
    "/admin/people",
    "/admin/curation",
    "/admin/service-accounts",
    "/admin/connections",
    "/admin/audit",
    "/admin/ops",
    "/admin/warehouse-resources",
    "/admin/usage",
  ]);
});

it("picks a settings page from the picker on a narrow screen", async () => {
  const { router } = await openAt("/settings/following");
  const picker = document.querySelector<HTMLSelectElement>(
    'select[aria-label="Settings page"]',
  );
  if (!picker) throw new Error("Missing the Settings page picker");
  await act(async () => {
    picker.value = "/settings/alerts";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(router.state.location.pathname).toBe("/settings/alerts");
});
