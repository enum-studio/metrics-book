import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as apiClient from "../api/client";
import { DEFAULT_UI } from "../../../api/src/services/ui-core";
import { shellQuery } from "../pages/data";
import { shellQueryKey } from "../pages/shell-key";
import { sectionOn, useUi } from "./ui";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// An absolute origin, so each request reaches the fetch the test spies on.
vi.mock("../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});

let shells: unknown[];
let root: Root | undefined;
beforeEach(() => {
  shells = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(request.url).pathname;
    if (path !== "/api/v1/shell") throw new Error(`Unexpected ${path}`);
    // The second shell turns Goals off, so the screen shows which one it read.
    const shell = {
      ui: { ...DEFAULT_UI, sections: { off: shells.length ? ["goals"] : [] } },
    };
    shells.push(shell);
    return Promise.resolve(Response.json(shell));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function Shell() {
  useQuery(shellQuery);
  return null;
}
function Goals() {
  return <output>{String(sectionOn(useUi(), "goals"))}</output>;
}

// useUi only reads the cached shell. Mounted after the shell route's own
// reader, it must not leave the query unable to fetch: invalidating the
// shell still refetches it through shellQuery, and useUi shows the new one.
it("refetches the shell through shellQuery when its key is invalidated with useUi mounted", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <QueryClientProvider client={client}>
        <Shell />
        <Goals />
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => {
    expect(client.getQueryState(shellQueryKey)?.status).toBe("success");
  });
  expect(shells).toHaveLength(1);
  expect(document.querySelector("output")?.textContent).toBe("true");
  await act(() => client.invalidateQueries({ queryKey: shellQueryKey }));
  expect(shells).toHaveLength(2);
  expect(client.getQueryState(shellQueryKey)?.error).toBeNull();
  await vi.waitFor(() => {
    expect(document.querySelector("output")?.textContent).toBe("false");
  });
});
