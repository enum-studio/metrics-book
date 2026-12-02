// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setUpPressed } from "./pressed";

let seen: (entries: { isIntersecting: boolean }[]) => void = () => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `
<div data-group>
  <button type="button" aria-pressed="true">A</button>
  <button type="button" aria-pressed="false">B</button>
  <button type="button" aria-pressed="false">C</button>
</div>`;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof seen) {
        seen = callback;
      }
      observe() {
        return undefined;
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const group = () => document.querySelector("[data-group]") as HTMLElement;
const buttons = () => [...group().querySelectorAll("button")];
const pressed = () =>
  buttons().map((b) => b.getAttribute("aria-pressed") === "true");

describe("pressed buttons", () => {
  it("presses the button picked and only that one", () => {
    const onPress = vi.fn();
    setUpPressed(group(), { onPress });
    buttons()[2].click();
    expect(pressed()).toEqual([false, false, true]);
    expect(onPress).toHaveBeenLastCalledWith(2, true);
  });

  it("turns while in view and stops for good once someone picks", () => {
    const onPress = vi.fn();
    setUpPressed(group(), { onPress, every: 1000 });
    vi.advanceTimersByTime(3000);
    expect(onPress).not.toHaveBeenCalled();
    seen([{ isIntersecting: true }]);
    vi.advanceTimersByTime(1000);
    expect(pressed()).toEqual([false, true, false]);
    expect(onPress).toHaveBeenLastCalledWith(1, false);
    buttons()[0].click();
    vi.advanceTimersByTime(5000);
    expect(pressed()).toEqual([true, false, false]);
  });

  it("waits while the pointer is inside", () => {
    setUpPressed(group(), { onPress: vi.fn(), every: 1000 });
    seen([{ isIntersecting: true }]);
    group().dispatchEvent(new Event("pointerenter"));
    vi.advanceTimersByTime(3000);
    expect(pressed()).toEqual([true, false, false]);
    group().dispatchEvent(new Event("pointerleave"));
    vi.advanceTimersByTime(1000);
    expect(pressed()).toEqual([false, true, false]);
  });

  it("never turns when motion is reduced", () => {
    setUpPressed(group(), { onPress: vi.fn(), every: 1000, still: true });
    seen([{ isIntersecting: true }]);
    vi.advanceTimersByTime(5000);
    expect(pressed()).toEqual([true, false, false]);
  });
});
