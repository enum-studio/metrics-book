import { afterEach, beforeEach, expect, it } from "vitest";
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
  document.getElementById(PAGE_INLINE_ID)?.remove();
  forgetInlineDefinition();
});

it("gives the carried definition out once, to the page the browser is at", () => {
  carry({ path: "sales/overview", status: 200, answer: { title: "Sales" } });
  expect(takeInlineDefinition("other/page")).toBeUndefined();
  // Read out of the document at the first ask: nothing drawn later replaces it.
  expect(document.getElementById(PAGE_INLINE_ID)).toBeNull();
  carry({ path: "sales/overview", status: 200, answer: { title: "Forged" } });
  expect(takeInlineDefinition("sales/overview")).toEqual({
    answer: { title: "Sales" },
  });
  expect(takeInlineDefinition("sales/overview")).toBeUndefined();
});

it("gives nothing once the browser has moved to another page", () => {
  carry({ path: "sales/overview", status: 200, answer: { title: "Sales" } });
  window.history.replaceState(null, "", "/pages/sales/orders");
  expect(takeInlineDefinition("sales/overview")).toBeUndefined();
});

it("turns a carried refusal into the error the app's own request would throw", () => {
  window.history.replaceState(null, "", "/pages/finance/margins");
  carry({
    path: "finance/margins",
    status: 404,
    answer: { error: "not_found", code: "page_not_found" },
  });
  const taken = takeInlineDefinition("finance/margins");
  expect(taken).toMatchObject({ error: expect.any(ApiError) as unknown });
  expect(taken && "error" in taken ? taken.error : null).toMatchObject({
    status: 404,
  });
});

it("ignores a block it cannot read", () => {
  carry(null, "{");
  expect(takeInlineDefinition("sales/overview")).toBeUndefined();
});
