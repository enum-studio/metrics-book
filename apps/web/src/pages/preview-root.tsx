import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
  type RouteComponent,
} from "@tanstack/react-router";
import { MAP_PLACE } from "./blocks/map/place";

/**
 * The page preview's root. Blocks link to the catalog with the router's Link,
 * which throws outside a router and unmounts the whole preview. One root route
 * on memory history lets those links draw without the app's routes, and never
 * touches the preview's own address. `place` is the one thing of the page's
 * address a block reads for itself: where its map opens.
 */
export function previewRoot(
  client: QueryClient,
  component: RouteComponent,
  place?: string,
) {
  const router = createRouter({
    routeTree: createRootRoute({ component }),
    history: createMemoryHistory({
      initialEntries: [
        place === undefined
          ? "/"
          : `/?${new URLSearchParams({ [MAP_PLACE]: place }).toString()}`,
      ],
    }),
  });
  return {
    router,
    element: (
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    ),
  };
}
