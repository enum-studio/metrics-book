import { QueryClient } from "@tanstack/react-query";
import { act, lazy, use } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { pageSettled } from "../settled";
import { ReportRenderer } from "./deferred";
import { loadOnce } from "./renderers";

it("keeps a report pending from chunk loading through the frame's draw", async () => {
  const client = new QueryClient();
  client.setQueryData(["pages", "page", "overview"], { sections: [] });
  const chunk = Promise.withResolvers<{ default: () => React.JSX.Element }>();
  const Frame = lazy(() => chunk.promise);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => {
      root.render(
        <ReportRenderer what="drawing">
          <Frame />
        </ReportRenderer>,
      );
    });
    expect(host.querySelector("[data-loading]")).not.toBeNull();
    expect(pageSettled(client)).toBe("pending");
    await act(async () => {
      chunk.resolve({
        default: () => <iframe data-custom-settled="pending" />,
      });
      await chunk.promise;
    });
    expect(host.querySelector("[data-loading]")).toBeNull();
    expect(pageSettled(client)).toBe("pending");
    const frame = host.querySelector("iframe");
    expect(frame).not.toBeNull();
    frame?.setAttribute("data-custom-settled", "passed");
    expect(pageSettled(client)).toBe("passed");
  } finally {
    act(() => {
      root.unmount();
    });
    host.remove();
    client.clear();
  }
});

it("draws a renderer whose code has loaded in the first render, with no fallback", async () => {
  const load = loadOnce(() =>
    Promise.resolve({ View: () => <svg data-drawn="" /> }),
  );
  await load();
  function Reader() {
    const { View } = use(load());
    return <View />;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    // A synchronous render: a renderer that suspended would show its fallback.
    act(() => {
      root.render(
        <ReportRenderer what="chart">
          <Reader />
        </ReportRenderer>,
      );
    });
    expect(host.querySelector("[data-loading]")).toBeNull();
    expect(host.querySelector("[data-drawn]")).not.toBeNull();
  } finally {
    act(() => {
      root.unmount();
    });
    host.remove();
  }
});

it("loads a renderer once, and asks again after a failed load", async () => {
  const modules = [Promise.reject(new Error("offline")), Promise.resolve(2)];
  let calls = 0;
  const load = loadOnce(() => modules[calls++] ?? Promise.resolve(0));
  await expect(load()).rejects.toThrow("offline");
  await expect(load()).resolves.toBe(2);
  await expect(load()).resolves.toBe(2);
  expect(calls).toBe(2);
});
