import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
  type RouteComponent,
} from "@tanstack/react-router";

/**
 * The page preview's root. Blocks link to the catalog with the router's Link,
 * which throws outside a router and unmounts the whole preview. One root route
 * on memory history lets those links draw without the app's routes, and never
 * touches the preview's own address.
 */
export function previewRoot(client: QueryClient, component: RouteComponent) {
  const router = createRouter({
    routeTree: createRootRoute({ component }),
    history: createMemoryHistory(),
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
