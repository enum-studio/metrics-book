import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import {
  forgetInlineDefinition,
  PAGE_INLINE_ID,
  takeInlineDefinition,
} from "./page-inline";

function carry(inline: unknown, text = JSON.stringify(inline)) {
  const block = document.createElement("script");
  block.type = "application/json";
  block.id = PAGE_INLINE_ID;
  block.textContent = text;
  document.body.append(block);
}
beforeEach(() => {
  window.history.replaceState(null, "", "/pages/sales/overview");
});
afterEach(() => {
  for (const block of document.querySelectorAll(`#${PAGE_INLINE_ID}`))
    block.remove();
  forgetInlineDefinition();
});

it("gives the carried definition out once, to the page the browser is at", async () => {
  carry({ path: "sales/overview", status: 200, answer: { title: "Sales" } });
  expect(await takeInlineDefinition("other/page")).toBeUndefined();
  // Read once at the first ask: nothing added later replaces it. The block
  // stays for the boot script, which may read it second.
  expect(document.getElementById(PAGE_INLINE_ID)).not.toBeNull();
  document.getElementById(PAGE_INLINE_ID)?.remove();
  carry({ path: "sales/overview", status: 200, answer: { title: "Forged" } });
  expect(await takeInlineDefinition("sales/overview")).toEqual({
    answer: { title: "Sales" },
  });
  expect(await takeInlineDefinition("sales/overview")).toBeUndefined();
});

it("gives nothing once the browser has moved to another page", async () => {
  carry({ path: "sales/overview", status: 200, answer: { title: "Sales" } });
  window.history.replaceState(null, "", "/pages/sales/orders");
  expect(await takeInlineDefinition("sales/overview")).toBeUndefined();
});

it("turns a carried refusal into the error the app's own request would throw", async () => {
  window.history.replaceState(null, "", "/pages/finance/margins");
  carry({
    path: "finance/margins",
    status: 404,
    answer: { error: "not_found", code: "page_not_found" },
  });
  const taken = await takeInlineDefinition("finance/margins");
  expect(taken).toMatchObject({ error: expect.any(ApiError) as unknown });
  expect(taken && "error" in taken ? taken.error : null).toMatchObject({
    status: 404,
  });
});

it("ignores a block it cannot read", async () => {
  carry(null, "{");
  expect(await takeInlineDefinition("sales/overview")).toBeUndefined();
});

it("waits for a block that arrives after the app asks, while the document loads", async () => {
  const state = vi
    .spyOn(document, "readyState", "get")
    .mockReturnValue("loading");
  try {
    const taken = takeInlineDefinition("sales/overview");
    // Another page's ask does not wait for the document.
    expect(await takeInlineDefinition("other/page")).toBeUndefined();
    carry({ path: "sales/overview", status: 200, answer: { title: "Sales" } });
    state.mockReturnValue("interactive");
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(await taken).toEqual({ answer: { title: "Sales" } });
  } finally {
    state.mockRestore();
  }
});

it("never takes a block from inside what the app draws", async () => {
  const drawn = document.createElement("div");
  document.body.append(drawn);
  const forged = document.createElement("script");
  forged.type = "application/json";
  forged.id = PAGE_INLINE_ID;
  forged.textContent = JSON.stringify({
    path: "sales/overview",
    status: 200,
    answer: { title: "Forged" },
  });
  drawn.append(forged);
  try {
    carry({ path: "sales/overview", status: 200, answer: { title: "Sales" } });
    expect(await takeInlineDefinition("sales/overview")).toEqual({
      answer: { title: "Sales" },
    });
  } finally {
    drawn.remove();
  }
});
