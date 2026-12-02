import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { FollowingList } from "./following";
it("links followed metrics and unfollows from the phone card row", async () => {
  let removed: string | undefined;
  const container = document.createElement("div");
  const root = createRoot(container);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <FollowingList
          metrics={["shop.total_sales"]}
          pending={false}
          onUnfollow={(metric) => {
            removed = metric;
          }}
        />
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  try {
    await act(async () => {
      root.render(<RouterProvider router={router} />);
      await router.load();
    });
    expect(container.querySelector(".data-table .data-row")).not.toBeNull();
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      "/catalog/metrics/shop/total_sales",
    );
    expect(container.textContent).toContain("Total sales");
    expect(container.textContent).toContain("Shop");
    act(() => container.querySelector("button")?.click());
    expect(removed).toBe("shop.total_sales");
  } finally {
    act(() => {
      root.unmount();
    });
  }
});

it("explains an empty following list", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <FollowingList
          metrics={[]}
          pending={false}
          onUnfollow={() => {
            throw new Error("There is no metric to unfollow");
          }}
        />,
      );
    });
    expect(
      container.querySelector("[data-empty-state]")?.textContent,
    ).toContain("You follow no metrics yet");
    expect(container.querySelector("button")).toBeNull();
  } finally {
    act(() => {
      root.unmount();
    });
  }
});
