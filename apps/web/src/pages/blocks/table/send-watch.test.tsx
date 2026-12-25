import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { actionSendQuery } from "./action-send";
import { useSendWatch } from "./send-watch";

it("asks the apps again when a watched send ends", async () => {
  // What is cached stands: nothing here asks the api.
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  const { queryKey } = actionSendQuery("send");
  client.setQueryData(queryKey, { status: "pending" } as never);
  const invalidated = vi.spyOn(client, "invalidateQueries");
  let watch: (sendId: string) => void = () => undefined;
  function Page() {
    const sends = useSendWatch();
    watch = sends.watch;
    return sends.watched;
  }
  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <Page />
      </QueryClientProvider>,
    );
  });
  act(() => {
    watch("send");
  });
  expect(invalidated).not.toHaveBeenCalled();
  act(() => {
    client.setQueryData(queryKey, { status: "done", effect: "all" } as never);
  });
  await vi.waitFor(() => {
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ["live"] });
  });
  act(() => {
    root.unmount();
  });
  client.clear();
});
