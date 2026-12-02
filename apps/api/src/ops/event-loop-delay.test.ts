import { afterEach, expect, it, vi } from "vitest";
import {
  createEventLoopDelayWindow,
  type DelayHistogram,
} from "./event-loop-delay.js";

afterEach(() => {
  vi.useRealTimers();
});

function histogram(windows: { p99: number; max: number }[]) {
  let current = 0;
  const calls: string[] = [];
  const fake: DelayHistogram = {
    enable: () => {
      calls.push("enable");
      return true;
    },
    disable: () => {
      calls.push("disable");
      return true;
    },
    percentile: (percentile: number) => {
      expect(percentile).toBe(99);
      return windows[current]?.p99 ?? 0;
    },
    get max() {
      return windows[current]?.max ?? 0;
    },
    reset: () => {
      calls.push("reset");
      current++;
    },
  };
  return { fake, calls };
}

it("reports the last full minute's lateness and when it closed", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { fake, calls } = histogram([
    { p99: 30_000_000, max: 260_000_000 },
    // An idle minute ticks at about the resolution, which is no lateness.
    { p99: 9_700_000, max: 13_000_000 },
  ]);
  let clock = 1_000_000;
  const window = createEventLoopDelayWindow({
    histogram: fake,
    resolutionMs: 10,
    now: () => clock,
  });
  // Before a minute has passed there is nothing whole to report.
  expect(window.last()).toBeUndefined();
  clock += 60_000;
  vi.advanceTimersByTime(60_000);
  expect(window.last()).toEqual({ p99Ms: 20, maxMs: 250, endSeconds: 1_060 });
  vi.advanceTimersByTime(59_999);
  expect(window.last()).toEqual({ p99Ms: 20, maxMs: 250, endSeconds: 1_060 });
  clock += 60_000;
  vi.advanceTimersByTime(1);
  expect(window.last()).toEqual({ p99Ms: 0, maxMs: 3, endSeconds: 1_120 });
  window.close();
  expect(calls).toEqual(["enable", "reset", "reset", "disable"]);
});

it("measures a real stall of the event loop", async () => {
  const window = createEventLoopDelayWindow({ windowMs: 1_000 });
  // Let the sampling timer start before the loop is blocked.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const until = performance.now() + 200;
  while (performance.now() < until);
  // The first window holds the stall however late it closes, so wait for it.
  while (window.last() === undefined)
    await new Promise((resolve) => setTimeout(resolve, 50));
  window.close();
  // A stall can only lengthen under load, so this lower bound holds anywhere.
  expect(window.last()?.maxMs).toBeGreaterThanOrEqual(150);
});
