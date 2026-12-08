import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import CustomBlock, { CustomFrame } from ".";
import { pageFilters } from "../../filters";
import { brandQuery, parseBrand } from "../../../shell/brand";
import { KIT } from "./look.fixture";

// A kit.css that could end the style and run markup: kitHead refuses it.
vi.mock("@metrics-book/kit/kit.css?raw", () => ({
  default: ".a{}</style><script>parent.postMessage('owned','*')</script>",
}));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const filters = pageFilters(
  [],
  {},
  { today: "2026-12-07", weekStarts: "monday" },
);

const brand = parseBrand({
  name: "Acme",
  paths: {},
  locale: "en-GB",
  currency: "EUR",
  modes: ["light", "dark"],
  default_mode: "system",
  week_starts: "monday",
  density: "comfortable",
  components: {
    rail: { style: "light" },
    page: { inset: "normal" },
    kpi_tiles: { layout: "cards" },
    segmented: { style: "joined" },
    section_titles: { numbered: false },
  },
  kit: KIT,
});

async function mount(children: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  client.setQueryData(brandQuery.queryKey, brand);
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <p data-sibling>The sibling block</p>
        {children}
        <p data-sibling>The next block</p>
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  return {
    element,
    done() {
      act(() => {
        root.unmount();
      });
      element.remove();
      client.clear();
    },
  };
}

it("fails only the custom block, writing nothing into its frame, when the kit block is refused", async () => {
  const page = await mount(
    <CustomBlock
      inputs={{ code: { text: "document.body.dataset.probe = 'drawn';" } }}
      filters={filters}
      parameter={null}
      width="half"
      theme="light"
    />,
  );
  try {
    // The block's own error box, as any block that fails draws it.
    expect(page.element.querySelector("[role=alert]")?.textContent).toContain(
      "Something went wrong",
    );
    expect(page.element.querySelector("iframe")).toBeNull();
    expect(page.element.querySelectorAll("[data-sibling]")).toHaveLength(2);
    expect(page.element.innerHTML).not.toContain("owned");
  } finally {
    page.done();
  }
});

it("catches a refused kit block in the frame's effect, so the page keeps its other blocks", async () => {
  const page = await mount(
    <CustomFrame
      inputs={{}}
      filters={filters}
      parameter={null}
      width="half"
      theme="light"
      script="document.body.dataset.probe = 'drawn';"
      data={null}
      datasets={{}}
      actions={[]}
      brand={DEFAULT_NUMBER_BRAND}
      look={KIT}
    />,
  );
  try {
    const frame = page.element.querySelector("iframe");
    const frameDocument = frame?.contentDocument;
    if (!frame || !frameDocument) throw new Error("Custom block frame missing");
    // A frame with a body, so only the kit block can stop the block drawing.
    if (frameDocument.querySelector("body") === null)
      (
        frameDocument.querySelector("html") ??
        frameDocument.appendChild(frameDocument.createElement("html"))
      ).append(frameDocument.createElement("body"));
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
      await Promise.resolve();
    });
    // The block's own error box, as any block that fails draws it.
    expect(page.element.querySelector("[role=alert]")?.textContent).toContain(
      "Something went wrong",
    );
    expect(frame.getAttribute("data-custom-settled")).toBe("failed");
    expect(frameDocument.body.innerHTML).toBe("");
    expect(frameDocument.documentElement.outerHTML).not.toContain("owned");
    expect(page.element.querySelectorAll("[data-sibling]")).toHaveLength(2);
  } finally {
    page.done();
  }
});
