import { QueryClient } from "@tanstack/react-query";
import { act, lazy } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { pageSettled } from "../settled";
import { ReportRenderer } from "./deferred";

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
