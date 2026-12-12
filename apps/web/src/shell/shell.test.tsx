import { onlineManager } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { close, openAt } from "../pages/test-open";
import { meQuery } from "./theme";

afterEach(() => {
  onlineManager.setOnline(true);
  Reflect.deleteProperty(navigator, "onLine");
  close();
});

const banner = () => document.querySelector(".offline-banner");
const notice = () =>
  document.querySelector(".command-notice-region")?.textContent;

it("says the numbers are from the last load while TanStack Query is offline", async () => {
  await openAt("/catalog");
  expect(banner()).toBeNull();
  act(() => {
    onlineManager.setOnline(false);
  });
  expect(banner()?.getAttribute("role")).toBe("status");
  expect(banner()?.textContent).toContain(
    "The numbers shown are from the last load and refresh when you're back online.",
  );
  expect(document.querySelector("[role=alert]")).toBeNull();
  act(() => {
    onlineManager.setOnline(true);
  });
  expect(banner()).toBeNull();
  expect(notice()).toBe("Back online. The numbers refresh now.");
});

it("follows the browser's own offline event", async () => {
  await openAt("/catalog");
  act(() => {
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => false,
    });
    window.dispatchEvent(new Event("offline"));
  });
  expect(banner()).not.toBeNull();
});

it("marks dbt models, not Catalog, on a short lineage address", async () => {
  await openAt("/catalog/lineage/orders");
  const current = [
    ...document.querySelectorAll('nav[aria-label="Main"] [aria-current]'),
  ].map((link) => link.textContent);
  expect(current).toContain("dbt models");
  expect(current).not.toContain("Catalog");
});

it.each(["/settings/alerts", "/admin/curation", "/catalog"])(
  "marks the shell as signed in on %s",
  async (path) => {
    await openAt(path);
    expect(document.querySelector('[data-shell="signed-in"]')).not.toBeNull();
  },
);

it("leaves the public demo's shell unmarked", async () => {
  await openAt("/catalog", (client) => {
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
  expect(document.querySelector("[data-shell]")).toBeNull();
});
