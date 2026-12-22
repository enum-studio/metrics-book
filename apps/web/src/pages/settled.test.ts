import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { pageSettled } from "./settled";

it("waits for nested block reads, fails errors and ignores a missing annotation type", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  expect(pageSettled(client)).toBe("pending");
  client.setQueryData(["pages", "page", "overview"], { sections: [] });
  expect(pageSettled(client)).toBe("passed");
  let finish: ((value: number) => void) | undefined;
  const pending = client.query({
    queryKey: ["pages", "tile"],
    queryFn: () =>
      new Promise<number>((resolve) => {
        finish = resolve;
      }),
  });
  expect(pageSettled(client)).toBe("pending");
  finish?.(1);
  await pending;
  expect(pageSettled(client)).toBe("passed");
  await client
    .query({
      queryKey: ["pages", "broken"],
      queryFn: () => Promise.reject(new Error("query failed")),
    })
    .catch(() => undefined);
  expect(pageSettled(client)).toBe("failed");
});

it("waits for custom frame drawing and carries its failure", () => {
  const client = new QueryClient();
  client.setQueryData(["pages", "page", "overview"], { sections: [] });
  const frame = document.createElement("iframe");
  frame.setAttribute("data-custom-settled", "pending");
  document.body.append(frame);
  try {
    expect(pageSettled(client)).toBe("pending");
    frame.setAttribute("data-custom-settled", "passed");
    expect(pageSettled(client)).toBe("passed");
    frame.setAttribute("data-custom-settled", "failed");
    expect(pageSettled(client)).toBe("failed");
  } finally {
    frame.remove();
    client.clear();
  }
});

it("waits for a block whose code still loads, which has no query and no frame", () => {
  const client = new QueryClient();
  client.setQueryData(["pages", "page", "overview"], { sections: [] });
  const block = document.createElement("div");
  block.setAttribute("data-block", "table");
  const loading = document.createElement("p");
  loading.setAttribute("data-loading", "");
  // The app around the page, such as a sidebar still loading, holds nothing back.
  const around = loading.cloneNode() as HTMLElement;
  document.body.append(around);
  expect(pageSettled(client)).toBe("passed");
  block.append(loading);
  document.body.append(block);
  try {
    expect(pageSettled(client)).toBe("pending");
    // One that is not rendered would not print.
    loading.checkVisibility = () => false;
    expect(pageSettled(client)).toBe("passed");
  } finally {
    block.remove();
    around.remove();
    client.clear();
  }
});

it("waits for the page read's last line, a stop line included", () => {
  const client = new QueryClient();
  client.setQueryData(["pages", "page", "overview"], { sections: [] });
  const key = ["pages", "read", "overview", {}, null, null];
  const snapshot = {
    generation: 1,
    phase: "reading",
    parts: new Map(),
    stop: null,
    queries: null,
  };
  // A read whose stream is not fetching but has not ended is not done.
  client.setQueryData(key, snapshot);
  expect(pageSettled(client)).toBe("pending");
  client.setQueryData(key, { ...snapshot, phase: "done", queries: 3 });
  expect(pageSettled(client)).toBe("passed");
  client.setQueryData(key, { ...snapshot, phase: "stopped" });
  expect(pageSettled(client)).toBe("passed");
  client.clear();
});
