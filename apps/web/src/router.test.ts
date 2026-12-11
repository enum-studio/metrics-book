import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { shellQueryKey } from "./pages/shell-key";
import { afterEach, expect, it, vi } from "vitest";
import { clearMorph } from "./charts/morph";
import { createAppRouter } from "./router";

afterEach(() => {
  clearMorph();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "startViewTransition");
});

const motion = (reduce: boolean) => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduce && query.includes("reduce"),
  }));
};

/** A metric page's header, as MetricHeader draws it. */
function header() {
  const element = document.createElement("header");
  element.dataset.metricHeader = "shop.net_sales";
  const title = document.createElement("h1");
  title.dataset.morph = "name";
  element.append(title);
  document.body.append(element);
  return title;
}

function transitions(ready: () => Promise<void> = () => Promise.resolve()) {
  let finish: () => void = () => undefined;
  const start = vi.fn((update: () => Promise<void>) => {
    const done = update();
    return {
      updateCallbackDone: done,
      ready: ready(),
      finished: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    };
  });
  Reflect.set(document, "startViewTransition", start);
  return {
    start,
    finish: () => {
      finish();
    },
  };
}

it("turns view transitions on, morphs a metric header back into its tile and clears the name when it finishes", async () => {
  motion(false);
  const router = createAppRouter(new QueryClient());
  expect(router.options.defaultViewTransition).toBe(true);
  const title = header();
  const { start, finish } = transitions();
  const update = vi.fn(() => Promise.resolve());
  await router.startViewTransition(update);
  expect(start).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledOnce();
  expect(title.style.getPropertyValue("view-transition-name")).toBe(
    "mb-morph-name",
  );
  finish();
  await vi.waitFor(() => {
    expect(title.style.getPropertyValue("view-transition-name")).toBe("");
  });
});

it("lets a transition another navigation skips go without an unhandled rejection", async () => {
  motion(false);
  const router = createAppRouter(new QueryClient());
  // Vitest fails the run on an unhandled rejection, so this proves ready's is caught.
  const { start, finish } = transitions(() =>
    Promise.reject(new DOMException("Transition was skipped", "AbortError")),
  );
  const update = vi.fn(() => Promise.resolve());
  await router.startViewTransition(update);
  expect(start).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledOnce();
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

it("changes the page without a transition for people who ask for less motion", async () => {
  motion(true);
  const router = createAppRouter(new QueryClient());
  const title = header();
  const { start } = transitions();
  const update = vi.fn(() => Promise.resolve());
  await router.startViewTransition(update);
  expect(update).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(title.style.getPropertyValue("view-transition-name")).toBe("");
});

it("skips the report requests on navigation when the shell has disabled Pages", async () => {
  const client = new QueryClient();
  client.setQueryData(shellQueryKey, {
    ui: { enabled: true, sections: { off: ["pages"] }, links: {} },
  });
  const query = vi
    .spyOn(client, "query")
    .mockRejectedValue(new Error("Unexpected request"));
  const router = createAppRouter(client);
  router.update({
    ...router.options,
    history: createMemoryHistory({ initialEntries: ["/pages/sales/overview"] }),
  });
  await router.load();
  expect(
    router.state.matches.some(
      (match) => match.routeId === "/shell/wide/pages/$",
    ),
  ).toBe(true);
  expect(query).not.toHaveBeenCalled();
});
