import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWindowCounter } from "./window-counter.js";

const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

// Send one event every interval for duration, recording the counter's view
// just after each event.
function steady(intervalMs: number, durationMs: number) {
  const counter = createWindowCounter(10);
  const seen: { current: number; recent: number }[] = [];
  for (let at = 0; at < durationMs; at += intervalMs) {
    vi.setSystemTime(at);
    counter.count("requests:flood", 120, MINUTE);
    seen.push({
      current: counter.get("requests:flood")?.count ?? 0,
      recent: counter.recent("requests:flood", MINUTE),
    });
  }
  return seen;
}

it("counts up to the maximum per window and starts again after it", () => {
  const counter = createWindowCounter(10);
  expect(counter.count("a", 2, MINUTE)).toBe(true);
  expect(counter.count("a", 2, MINUTE)).toBe(true);
  expect(counter.count("a", 2, MINUTE)).toBe(false);
  expect(counter.count("a", 2, MINUTE, false)).toBe(false);
  vi.setSystemTime(MINUTE);
  expect(counter.count("a", 2, MINUTE, false)).toBe(true);
  expect(counter.get("a")?.count).toBe(2);
  expect(counter.count("a", 2, MINUTE)).toBe(true);
  expect(counter.get("a")).toMatchObject({ at: MINUTE, count: 1 });
});

it("evicts the least recently started key at capacity", () => {
  const counter = createWindowCounter(2);
  counter.count("a", 5, MINUTE);
  counter.count("b", 5, MINUTE);
  vi.setSystemTime(MINUTE);
  counter.count("a", 5, MINUTE);
  counter.count("c", 5, MINUTE);
  expect(counter.get("b")).toBeUndefined();
  expect(counter.get("a")?.count).toBe(1);
  expect(counter.get("c")?.count).toBe(1);
});

it("keeps a steady sender of sixty a minute above twenty at every window start", () => {
  const seen = steady(1_000, 4 * MINUTE).slice(60);
  // The fixed window alone restarts below twenty once a minute.
  expect(seen.some(({ current }) => current <= 20)).toBe(true);
  for (const { recent } of seen) expect(recent).toBeGreaterThan(55);
});

it("keeps a sender of twelve a minute at or below twenty across boundaries", () => {
  for (const { recent } of steady(5_000, 4 * MINUTE))
    expect(recent).toBeLessThanOrEqual(20);
});

it("forgets a sender two windows after it stops", () => {
  const counter = createWindowCounter(10);
  for (let at = 0; at < MINUTE; at += 1_000) {
    vi.setSystemTime(at);
    counter.count("k", 120, MINUTE);
  }
  vi.setSystemTime(MINUTE + 30_000);
  expect(counter.recent("k", MINUTE)).toBeCloseTo(30, 0);
  vi.setSystemTime(2 * MINUTE);
  expect(counter.recent("k", MINUTE)).toBe(0);
  expect(counter.recent("unknown", MINUTE)).toBe(0);
});
