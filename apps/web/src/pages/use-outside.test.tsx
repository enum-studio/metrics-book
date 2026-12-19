import {
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from "@tanstack/react-query";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useAfterPageRead } from "./use-outside";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const turn = () =>
  act(async () => {
    await new Promise((done) => {
      setTimeout(done, 5);
    });
  });

// A chip's effects run before its page's, so the page's read starts after the
// chip has asked: the case a look at React's count alone gets wrong.
it("waits for a page read that starts in the same commit", async () => {
  const read = Promise.withResolvers<number>();
  const seen: boolean[] = [];
  function Chip({ wanted }: { wanted: string | undefined }) {
    seen.push(useAfterPageRead(wanted));
    return null;
  }
  function Page({ wanted }: { wanted: string | undefined }) {
    const client = useQueryClient();
    useEffect(() => {
      if (wanted !== undefined)
        void client.query({
          queryKey: ["pages", "read", wanted],
          queryFn: () => read.promise,
        });
    }, [client, wanted]);
    return <Chip wanted={wanted} />;
  }
  const client = new QueryClient();
  const root = createRoot(document.createElement("div"));
  const draw = (wanted: string | undefined) => {
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <Page wanted={wanted} />
        </QueryClientProvider>,
      );
    });
  };
  draw(undefined);
  draw("Pools");
  await turn();
  expect(seen).not.toContain(true);
  read.resolve(1);
  await turn();
  await turn();
  expect(seen.at(-1)).toBe(true);
  act(() => {
    root.unmount();
  });
});
