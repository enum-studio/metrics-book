import { afterEach, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { PAGE_INLINE_ID, takeInlineDefinition } from "./page-inline";

function carry(inline: unknown) {
  const block = document.createElement("script");
  block.type = "application/json";
  block.id = PAGE_INLINE_ID;
  block.textContent = JSON.stringify(inline);
  document.body.append(block);
}
afterEach(() => {
  document.getElementById(PAGE_INLINE_ID)?.remove();
});

it("gives the carried definition out once, to the page it was carried for", () => {
  carry({ path: "sales/overview", status: 200, answer: { title: "Sales" } });
  expect(takeInlineDefinition("other/page")).toBeUndefined();
  expect(takeInlineDefinition("sales/overview")).toEqual({
    answer: { title: "Sales" },
  });
  expect(takeInlineDefinition("sales/overview")).toBeUndefined();
});

it("turns a carried refusal into the error the app's own request would throw", () => {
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
  const block = document.createElement("script");
  block.type = "application/json";
  block.id = PAGE_INLINE_ID;
  block.textContent = "{";
  document.body.append(block);
  expect(takeInlineDefinition("sales/overview")).toBeUndefined();
});
