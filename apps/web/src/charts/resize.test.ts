import { afterEach, expect, it, vi } from "vitest";
import { redrawOnResize } from "./resize";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("redraws only for a size the chart was not drawn at", () => {
  let report: () => void = () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        report = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const element = document.createElement("div");
  let width = 600;
  Object.defineProperty(element, "clientWidth", { get: () => width });
  Object.defineProperty(element, "clientHeight", { get: () => 300 });
  const resize = vi.fn();
  const chart = { getWidth: () => 600, getHeight: () => 300, resize };
  redrawOnResize(chart as never, element);
  report();
  expect(resize).not.toHaveBeenCalled();
  width = 480;
  report();
  expect(resize).toHaveBeenCalledTimes(1);
});
