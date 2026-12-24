import type * as apiClient from "../../api/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { accountQueryReference } from "../../api/account-reference";
import { ValuesCsv } from "./csv";

vi.mock("../../api/client", async (importOriginal) => {
  const original = await importOriginal<typeof apiClient>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
const saved = vi.hoisted(() => vi.fn<(file: Blob, name: string) => void>());
vi.mock("../../shell/save-file", () => ({ saveFile: saved }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  saved.mockReset();
  vi.unstubAllGlobals();
});

it.each([
  { account: "person:viewer", reader: "person:viewer:1", kept: true },
  // A stack open to everyone reads and saves as anonymous.
  {
    account: "anonymous:anonymous",
    reader: "anonymous:anonymous:1",
    kept: true,
  },
  { account: "person:viewer", reader: "person:other:1", kept: false },
  { account: "anonymous:anonymous", reader: "person:other:1", kept: false },
  { account: "person:viewer", reader: undefined, kept: false },
])(
  "saves the rows on $account's screen read for $reader: $kept",
  async ({ account, reader, kept }) => {
    const asked: URL[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      asked.push(new URL(request.url));
      return Promise.resolve(
        new Response("month,orders\n", {
          headers: reader === undefined ? {} : { "x-answered-for": reader },
        }),
      );
    });
    const client = new QueryClient();
    const [kind, id] = account.split(":");
    client.setQueryData(accountQueryReference.queryKey, {
      kind,
      id,
    } as never);
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => {
      root?.render(
        <QueryClientProvider client={client}>
          <ValuesCsv
            name="sales.orders"
            href="http://api.test/api/v1/metrics/sales.orders/values?period=12m&format=csv"
          />
        </QueryClientProvider>,
      );
    });
    const button =
      document.querySelector<HTMLButtonElement>("button[data-csv]");
    act(() => {
      button?.click();
    });
    // State set while act runs shows once it ends: wait on the button after.
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(asked.map((url) => url.search)).toEqual(["?period=12m&format=csv"]);
    expect(saved.mock.calls.map(([, name]) => name)).toEqual(
      kept ? ["values.csv"] : [],
    );
    expect(document.querySelector('[role="alert"]') === null).toBe(kept);
  },
);

it("asks for nothing until it knows who is on the screen", () => {
  const asked = vi.fn();
  vi.stubGlobal("fetch", asked);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <ValuesCsv
          name="sales.orders"
          href="http://api.test/values?format=csv"
        />
      </QueryClientProvider>,
    );
  });
  const button = document.querySelector<HTMLButtonElement>("button[data-csv]");
  expect(button?.disabled).toBe(true);
  act(() => {
    button?.click();
  });
  expect(asked).not.toHaveBeenCalled();
});
