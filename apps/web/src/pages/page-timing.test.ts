import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { PageReadKey, PageReadSnapshot } from "./page-read";
import { markNavigation, watchPageTiming } from "./page-timing";

const frames = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        resolve();
      }),
    ),
  );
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

afterEach(() => {
  performance.clearMeasures();
  performance.clearMarks();
});

it("measures first figure, read done and settled from the navigation", async () => {
  const client = new QueryClient();
  markNavigation();
  const stop = watchPageTiming(client, key);
  try {
    client.setQueryData(["pages", "page", "overview"], { sections: [] });
    client.setQueryData(key, reading(new Map()));
    await frames();
    expect(measures()).toEqual([]);
    const answered = new Map([
      ["kpi:0 value", { status: "answer" as const, answer: {} as never }],
    ]);
    client.setQueryData(key, reading(answered));
    await frames();
    expect(measures()).toEqual(["mb:first-figure"]);
    const timing = { total_ms: 12, warehouse_ms: 3, overhead_ms: 9 };
    client.setQueryData(key, {
      ...reading(answered),
      phase: "done",
      queries: 1,
      timing,
    });
    await frames();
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
    await frames();
    expect(measures()).toHaveLength(3);
  } finally {
    stop();
    client.clear();
  }
});

it("reports a read kept from an earlier load without its timing", async () => {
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
    await frames();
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
    await frames();
    expect(measures()).toEqual([]);
  } finally {
    stop();
    client.clear();
  }
});

it("asks for one frame at a time, however many changes arrive", () => {
  const client = new QueryClient();
  markNavigation();
  const asked = vi.spyOn(window, "requestAnimationFrame");
  const stop = watchPageTiming(client, key);
  try {
    for (let index = 0; index < 100; index++)
      client.setQueryData(["pages", "detail", index], index);
    expect(asked).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    asked.mockRestore();
  }
});
