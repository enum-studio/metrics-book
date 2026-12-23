// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { expect, it } from "vitest";
// Imported by name too, so a change to the router selects this test
// (apps/cli/scripts/proof_plan.py).
import { routeTree } from "../src/router";
import { declaredRoutes } from "./declared-routes";
import { routePaths } from "./spec-routes";

// check:ui reads the routes before its first picture, in Node. The other route
// tests run in a simulated browser, where an app that needs one still loads.
it("reads the app's routes without a browser", async () => {
  expect("history" in globalThis).toBe(false);
  const router = createRouter({
    routeTree,
    context: { queryClient: new QueryClient() },
  });
  expect(await declaredRoutes()).toEqual(routePaths(router));
}, 60_000);
