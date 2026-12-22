import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { shellQueryKey } from "../pages/shell-key";
import { Explained, type Meaning } from "./explained";

// The way from an explained name to the metric's own page: only in a text that
// stays open, only where the project serves the page or names a template for
// it. How the text opens: explained.test.tsx.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

const SALES: Meaning = {
  name: "Net sales",
  text: "What customers paid after returns.",
  opens: { dataset: "shop", metric: "net_sales" },
};

async function show(
  meaning: Meaning,
  ui?: { off?: string[]; links?: Record<string, string> },
  sorted?: () => void,
) {
  const client = new QueryClient();
  if (ui !== undefined)
    client.setQueryData(shellQueryKey, {
      ui: {
        enabled: true,
        sections: { off: ui.off ?? [] },
        links: ui.links ?? {},
      },
    });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <QueryClientProvider client={client}>
          <p id="card" aria-hidden="true">
            <Explained alone meaning={meaning}>
              Net sales
            </Explained>
          </p>
          <button id="head">
            <Explained meaning={meaning}>Sales</Explained>
          </button>
          <div id="row" onClick={sorted}>
            <Explained alone meaning={meaning}>
              Row
            </Explained>
          </div>
        </QueryClientProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(<RouterProvider router={router} />);
    await router.load();
  });
}

const press = (selector: string) => {
  act(() => {
    document.querySelector<HTMLElement>(selector)?.click();
  });
};
const link = () =>
  document.querySelector<HTMLAnchorElement>("[data-explained] a");
const point = () => {
  vi.useFakeTimers();
  const name = document.querySelector("#head .explained");
  if (name === null) throw new Error("no name");
  act(() => {
    name.dispatchEvent(
      Object.assign(new MouseEvent("pointerover", { bubbles: true }), {
        pointerType: "mouse",
      }),
    );
    vi.advanceTimersByTime(150);
  });
};

it("offers the metric's page in a text that was pressed, as a link a screen reader can reach", async () => {
  await show(SALES);
  press("#card button");
  expect(link()?.textContent).toBe("Open the metric page");
  expect(link()?.getAttribute("href")).toBe("/catalog/metrics/shop/net_sales");
  // A card is read on its own, as a dialog named for the metric. (The focus
  // moves into it, which jsdom's popover cannot do: metric_name_security_test.)
  const panel = document.querySelector<HTMLElement>("[data-explained]");
  expect(panel?.getAttribute("aria-hidden")).toBeNull();
  expect(panel?.getAttribute("role")).toBe("dialog");
  expect(panel?.getAttribute("aria-label")).toBe("Net sales");
  expect(panel?.textContent).toContain("What customers paid");
});

it("stands in the body, so a press in it is no press on the heading it explains", async () => {
  const sorted = vi.fn();
  await show(SALES, undefined, sorted);
  press("#row button");
  sorted.mockClear();
  const panel = document.querySelector("[data-explained]");
  expect(panel?.parentElement).toBe(document.body);
  // The link's click, in the React tree under the heading's button, stops there.
  act(() => {
    link()?.addEventListener("click", (event) => {
      event.preventDefault();
    });
    link()?.click();
  });
  expect(sorted).not.toHaveBeenCalled();
});

it("gives the focus back to the name on Escape, and closes where a press lands outside", async () => {
  await show(SALES);
  press("#card button");
  const key = (type: string, init: KeyboardEventInit) => {
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent(type, { bubbles: true, ...init }),
      );
    });
  };
  key("keydown", { key: "Escape" });
  expect(document.querySelector("[data-explained]")).toBeNull();
  expect(document.activeElement).toBe(document.querySelector("#card button"));
  press("#card button");
  act(() => {
    document.body.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true }),
    );
  });
  expect(document.querySelector("[data-explained]")).toBeNull();
});

it("shows no link in a text opened by pointing, which lets the pointer through", async () => {
  await show(SALES);
  point();
  expect(document.querySelector("[data-explained]")?.textContent).toContain(
    "What customers paid",
  );
  expect(link()).toBeNull();
  expect(
    document.querySelector("[data-explained]")?.getAttribute("aria-hidden"),
  ).toBe("true");
});

it("shows no link for a name without a page to open", async () => {
  await show({ name: SALES.name, text: SALES.text });
  press("#card button");
  expect(document.querySelector("[data-explained]")).not.toBeNull();
  expect(link()).toBeNull();
});

it("shows no link where the catalog is off and no template names a page", async () => {
  await show(SALES, { off: ["catalog"] });
  press("#card button");
  expect(document.querySelector("[data-explained]")).not.toBeNull();
  expect(link()).toBeNull();
});

it("goes to the project's own page for it where the catalog is off", async () => {
  await show(SALES, {
    off: ["catalog"],
    links: { metric: "https://wiki.example.com/metrics/{dataset}/{name}" },
  });
  press("#card button");
  expect(link()?.getAttribute("href")).toBe(
    "https://wiki.example.com/metrics/shop/net_sales",
  );
});
