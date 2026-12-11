import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PageReadKey, PageReadSnapshot } from "./page-read";
import { markNavigation, watchPageTiming } from "./page-timing";

// Frames this file runs itself: a frame's callbacks run in the order asked,
// after its start time, on the clock performance.now() reads. jsdom's own
// frames pass a time on another clock.
const queue: FrameRequestCallback[] = [];
let asked = 0;
let now = 0;
const frame = () => {
  now += 16;
  const time = now;
  now += 1;
  for (const callback of queue.splice(0)) callback(time);
};
const frames = () => {
  frame();
  frame();
};
const measures = () =>
  performance
    .getEntriesByType("measure")
    .filter((entry) => entry.name.startsWith("mb:"))
    .map((entry) => entry.name);
const key: PageReadKey = ["pages", "read", "overview", {}, null, null];
const reading = (parts: PageReadSnapshot["parts"]): PageReadSnapshot => ({
  generation: 1,
  phase: "reading",
  parts,
  stop: null,
  queries: null,
});

beforeEach(() => {
  queue.length = 0;
  asked = 0;
  now = performance.now();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    asked++;
    return queue.push(callback);
  });
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
  performance.clearMeasures();
  performance.clearMarks();
});

it("measures first figure, read done and settled from the navigation", () => {
  const client = new QueryClient();
  markNavigation();
  const stop = watchPageTiming(client, key);
  try {
    client.setQueryData(["pages", "page", "overview"], { sections: [] });
    client.setQueryData(key, reading(new Map()));
    frames();
    expect(measures()).toEqual([]);
    const answered = new Map([
      ["kpi:0 value", { status: "answer" as const, answer: {} as never }],
    ]);
    client.setQueryData(key, reading(answered));
    frames();
    expect(measures()).toEqual(["mb:first-figure"]);
    const timing = { total_ms: 12, warehouse_ms: 3, overhead_ms: 9 };
    client.setQueryData(key, {
      ...reading(answered),
      phase: "done",
      queries: 1,
      timing,
    });
    frames();
    expect(measures()).toEqual([
      "mb:first-figure",
      "mb:read-done",
      "mb:settled",
    ]);
    const [done] = performance.getEntriesByName("mb:read-done", "measure") as [
      PerformanceMeasure,
    ];
    expect(done.detail).toEqual({ queries: 1, timing });
    expect(performance.getEntriesByName("mb:navigation", "mark")).toHaveLength(
      1,
    );
    // Settled ends the watch: a later change measures nothing more.
    client.setQueryData(key, reading(new Map()));
    frames();
    expect(measures()).toHaveLength(3);
  } finally {
    stop();
    client.clear();
  }
});

it("reports a read kept from an earlier load without its timing", () => {
  const client = new QueryClient();
  client.setQueryData(["pages", "page", "overview"], { sections: [] });
  client.setQueryData(key, {
    ...reading(new Map()),
    phase: "done",
    queries: 4,
    timing: { total_ms: 99 },
  });
  const stop = watchPageTiming(client, key);
  try {
    frames();
    const [done] = performance.getEntriesByName("mb:read-done", "measure") as [
      PerformanceMeasure,
    ];
    expect(done.detail).toEqual({ queries: 4, kept: true });
  } finally {
    stop();
    client.clear();
  }
});

it("measures nothing as settled when the page fails", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const stop = watchPageTiming(client, key);
  try {
    client.setQueryData(["pages", "page", "overview"], { sections: [] });
    await client
      .query({
        queryKey: ["pages", "broken"],
        queryFn: () => Promise.reject(new Error("query failed")),
      })
      .catch(() => undefined);
    frames();
    expect(measures()).toEqual([]);
  } finally {
    stop();
    client.clear();
  }
});

it("asks for one frame at a time, however many changes arrive", () => {
  const client = new QueryClient();
  markNavigation();
  const stop = watchPageTiming(client, key);
  try {
    for (let index = 0; index < 100; index++)
      client.setQueryData(["pages", "detail", index], index);
    expect(asked).toBe(1);
  } finally {
    stop();
  }
});

it("counts no frame a change landed in, as a chart drawing in its own frame", () => {
  const client = new QueryClient();
  markNavigation();
  // The chart asked for its frame before the watcher did.
  requestAnimationFrame(() => {
    client.setQueryData(["chart", "drawn"], true);
  });
  const stop = watchPageTiming(client, key);
  try {
    client.setQueryData(
      key,
      reading(
        new Map([
          ["kpi:0 value", { status: "answer" as const, answer: {} as never }],
        ]),
      ),
    );
    frame();
    frame();
    expect(measures()).toEqual([]);
    frame();
    expect(measures()).toEqual(["mb:first-figure"]);
  } finally {
    stop();
  }
});
