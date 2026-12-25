import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { createAppRouter } from "../src/router";
import { screens } from "../vite.dev.config";
import { routePaths } from "./spec-routes";

// The api renders these pages itself, so dev proxies them.
const API_PAGES = new Set(["/sign-in", "/consent", "/device"]);

it("answers every top-level route segment of the router with the SPA in dev", () => {
  const router = createAppRouter(new QueryClient());
  const missing = [
    ...new Set(
      routePaths(router).map((path) => `/${path.split("/")[1] ?? ""}`),
    ),
  ].filter((segment) => !API_PAGES.has(segment) && !screens.test(segment));
  expect(missing).toEqual([]);
});

it("answers a direct load of an app of the project", () => {
  expect(screens.test("/apps/purchasing/orders")).toBe(true);
});

it("answers a direct load of the book", () => {
  expect(screens.test("/book")).toBe(true);
  expect(screens.test("/book/areas/sales")).toBe(true);
});
