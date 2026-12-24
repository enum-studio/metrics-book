import { createRouter, type AnyRoute } from "@tanstack/react-router";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { routePaths } from "./spec-routes.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));

function isRouteTree(value: unknown): value is AnyRoute {
  return typeof value === "object" && value !== null && "children" in value;
}

/**
 * Every path the app's route tree declares, read in plain Node. It takes the
 * tree and not the started app (`createAppRouter`), which listens to the
 * browser it runs in: a route table needs no browser.
 */
export async function declaredRoutes(): Promise<string[]> {
  const vite = await createServer({
    root: WEB,
    logLevel: "error",
    server: { middlewareMode: true },
    appType: "custom",
  });
  try {
    const { routeTree } = await vite.ssrLoadModule("/src/router.tsx");
    if (!isRouteTree(routeTree))
      throw new Error("src/router.tsx exports no routeTree");
    return routePaths(createRouter({ routeTree }));
  } finally {
    await vite.close();
  }
}
