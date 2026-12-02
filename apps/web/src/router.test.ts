import { QueryClient } from "@tanstack/react-query";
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

function transitions() {
  let finish: () => void = () => undefined;
  const start = vi.fn((update: () => Promise<void>) => {
    const done = update();
    return {
      updateCallbackDone: done,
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
