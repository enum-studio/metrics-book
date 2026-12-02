import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "./data";
import { presentationSteps, presentQuery } from "./present";
import { close, openAt, PAGE } from "./test-open";
import { ApiError } from "../api/client";
import type { FilterSearch } from "./filters";

const page: Page = {
  ...PAGE,
  exports: ["present", "markdown", "pdf"],
  sections: [
    {
      title: "First",
      blocks: [
        { one: {} },
        { hidden: { exports: ["markdown"] } },
        { two: { exports: ["present", "pdf"] } },
      ],
    },
    { title: "Second", blocks: [{ three: {} }] },
  ],
};
const seed = (client: QueryClient) => {
  client.setQueryData(pageQuery(PAGE.path).queryKey, page);
  const filterViews: FilterSearch[] = [{}, { country: "DK" }];
  for (const filters of filterViews)
    client.setQueryData(presentQuery(page, filters, "light").queryKey, {
      format: "present",
      page: page.path,
    });
};
const button = (label: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent === label,
  );
  if (found === undefined) throw new Error(`Button ${label} missing`);
  return found;
};

afterEach(() => {
  close();
  Reflect.deleteProperty(document, "fullscreenEnabled");
  Reflect.deleteProperty(document.documentElement, "requestFullscreen");
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});

it("keeps direct Present links empty until the export decision succeeds and explains refusals", async () => {
  const { client, router } = await openAt(
    "/pages/sales/overview?export=present",
    (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, page);
    },
  );
  expect(document.querySelector("[data-block]")).toBeNull();
  expect(document.body.textContent).toContain("Opening presentation");
  await act(async () => {
    await expect(
      client.query({
        ...presentQuery(page, {}, "light"),
        queryFn: () =>
          Promise.reject(
            new ApiError(
              403,
              "pages.export_off",
              "Present is disabled",
              undefined,
              undefined,
              {
                field: "exports",
                value: "present",
                rule: null,
                suggestion: "Choose an enabled format.",
              },
            ),
          ),
      }),
    ).rejects.toThrow("Present is disabled");
  });
  await vi.waitFor(() => {
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "pages.export_off",
    );
  });
  expect(document.body.textContent).toContain("Choose an enabled format.");
  expect(document.querySelector("[data-block]")).toBeNull();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await router.load();
  });
  expect(router.state.location.search.export).toBeUndefined();
});

it("uses a section per step on wide screens and a block per step on phones", () => {
  expect(
    presentationSteps(page, false).map((section) => section.blocks.length),
  ).toEqual([2, 1]);
  expect(
    presentationSteps(page, true).map((section) => section.blocks.length),
  ).toEqual([1, 1, 1]);
});

it("offers only enabled formats and leaves the menu out when exports are off", async () => {
  await openAt("/pages/sales/overview");
  expect(document.querySelector("[data-export-menu]")).toBeNull();
  close();
  await openAt("/pages/sales/overview", seed);
  act(() => {
    button("Export").click();
  });
  expect(
    document.querySelector('[aria-label="Export formats"]')?.textContent,
  ).toBe("PresentMarkdownPDF");
});

it("opens Present without fullscreen support, hides the rail and filters and keeps the step in the URL", async () => {
  const { router } = await openAt("/pages/sales/overview?country=DK", seed);
  act(() => {
    button("Export").click();
  });
  await act(async () => {
    button("Present").click();
    await router.load();
  });
  expect(document.querySelector("[data-present]")).not.toBeNull();
  expect(document.querySelector("fieldset")).toBeNull();
  expect(document.querySelector("[data-block=hidden]")).toBeNull();
  expect(document.querySelector("[data-block=three]")).toBeNull();
  expect(router.state.location.search).toMatchObject({
    export: "present",
    step: "1",
    country: "DK",
  });
  await act(async () => {
    button("Next").click();
    await router.load();
  });
  expect(router.state.location.search).toMatchObject({ step: "2" });
  expect(document.querySelector("[data-block=one]")).toBeNull();
  expect(document.querySelector("[data-block=three]")).not.toBeNull();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    await router.load();
  });
  expect(router.state.location.search).toMatchObject({ step: "1" });
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await router.load();
  });
  expect(document.querySelector("[data-present]")).toBeNull();
  expect(router.state.location.search).toEqual({ country: "DK" });
});

it("opens a shared link at its step and bounds a step beyond the last", async () => {
  await openAt("/pages/sales/overview?export=present&step=2", seed);
  expect(document.querySelector("[data-block=three]")).not.toBeNull();
  expect(button("Next").disabled).toBe(true);
  close();
  await openAt("/pages/sales/overview?export=present&step=900", seed);
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe(
    "Step 2 of 2",
  );
});

it("shows one block at a time at phone width", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  await openAt("/pages/sales/overview?export=present&step=2", seed);
  expect(document.querySelectorAll("[data-block]")).toHaveLength(1);
  expect(document.querySelector("[data-block=two]")).not.toBeNull();
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe(
    "Step 2 of 3",
  );
});

it("filters printed blocks before mounting them", async () => {
  await openAt("/pages/sales/overview?export=pdf", seed);
  expect(document.querySelector("[data-block=hidden]")).toBeNull();
  expect(document.querySelector("[data-block=one]")).not.toBeNull();
  expect(document.querySelector("[data-block=two]")).not.toBeNull();
});

it("keeps the full-window presentation when the browser refuses fullscreen", async () => {
  const request = vi
    .fn()
    .mockRejectedValue(new DOMException("Fullscreen denied"));
  Object.defineProperty(document, "fullscreenEnabled", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(document.documentElement, "requestFullscreen", {
    configurable: true,
    value: request,
  });
  const { router } = await openAt("/pages/sales/overview", seed);
  act(() => {
    button("Export").click();
  });
  await act(async () => {
    button("Present").click();
    await router.load();
  });
  expect(request).toHaveBeenCalledOnce();
  expect(document.querySelector("[data-present]")).not.toBeNull();
  expect(button("Next").disabled).toBe(false);
});
