import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PageDefinition } from "../definition-context";
import type { Page } from "../data";
import { BlockCsv, CsvLines } from "./block-csv";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function show(csv: boolean) {
  act(() => {
    createRoot(document.body.appendChild(document.createElement("div"))).render(
      <PageDefinition.Provider value={{ csv } as Page}>
        <BlockCsv name="Visits: all" inputs={{}}>
          <CsvLines headings={["metric", "value"]} lines={[["Visits", 3]]} />
          <CsvLines headings={["metric", "value"]} lines={[["Members", 2]]} />
          <CsvLines headings={["metric", "value"]} lines={null} />
        </BlockCsv>
      </PageDefinition.Provider>,
    );
  });
  return document.querySelector<HTMLButtonElement>("[data-download]");
}

it("writes one file from what the block's figures report", async () => {
  let written: Blob | undefined;
  let name: string | undefined;
  vi.stubGlobal(
    "URL",
    Object.assign(URL, {
      createObjectURL: (blob: Blob) => {
        written = blob;
        return "blob:test";
      },
      revokeObjectURL: () => undefined,
    }),
  );
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    name = this.download;
  });
  // A desktop width: the menu opens as an anchored panel.
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const button = show(true);
  expect(button?.title).toBe("Download");
  act(() => {
    button?.click();
  });
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-csv]")?.click();
  });
  expect(await written?.text()).toBe(
    "metric,value\r\nMembers,2\r\nVisits,3\r\n",
  );
  expect(name).toBe("Visits  all.csv");
});

it("offers nothing where the page turns CSV off", () => {
  expect(show(false)).toBeNull();
});
