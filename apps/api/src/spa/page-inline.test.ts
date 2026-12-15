import { describe, expect, it } from "vitest";
import {
  definitionPath,
  inlineBlock,
  pagePathOf,
  personReadBody,
} from "./page-inline.js";

describe("pagePathOf", () => {
  it("names the page a screen path opens, decoded once", () => {
    expect(pagePathOf("/pages/management/overview")).toBe(
      "management/overview",
    );
    expect(pagePathOf("/pages/a%20b")).toBe("a b");
    expect(definitionPath("management/overview")).toBe(
      "/api/v1/pages/management%2Foverview",
    );
  });

  it("names none for another screen, an empty path, a dot segment or a bad escape", () => {
    for (const path of [
      "/",
      "/pages/",
      "/pages/.",
      "/pages/..",
      "/pages/%E0%A4%A",
      "/catalog",
    ])
      expect(pagePathOf(path), path).toBeNull();
  });
});

describe("personReadBody", () => {
  it("is the body a person's open page sends at an address with no query", () => {
    expect(personReadBody({ parameter: null })).toBe(
      '{"inline_complete":true,"defer_kpi_comparison_series":true}',
    );
    expect(
      personReadBody({
        parameter: { name: "customer", dimension: "c.id", value: "C-1" },
      }),
    ).toBe(
      '{"inline_complete":true,"defer_kpi_comparison_series":true,"parameter":"C-1"}',
    );
  });

  it("offers none for an entity page opened without an entity", () => {
    expect(
      personReadBody({
        parameter: { name: "customer", dimension: "c.id", value: "[customer]" },
      }),
    ).toBeUndefined();
  });

  it("offers none for a page with a needed filter that has no default", () => {
    const customer = {
      name: "customer",
      kind: "dimension",
      dimension: "c.id",
      needed: "one",
    };
    const body = (filter: object) =>
      personReadBody({ parameter: null, filter_definitions: [filter] });
    expect(body(customer)).toBeUndefined();
    expect(body({ ...customer, default: "C-1" })).toBeDefined();
    expect(body({ ...customer, needed: undefined })).toBeDefined();
  });

  it("offers none for an answer it cannot read", () => {
    expect(personReadBody(null)).toBeUndefined();
    expect(personReadBody({ parameter: { value: 7 } })).toBeUndefined();
  });
});

describe("inlineBlock", () => {
  it("escapes every < and the line separators, and parses back to the same value", () => {
    const answer = { title: "</script><!--   " };
    const block = inlineBlock({ path: "p", status: 200, answer });
    const inner = block.slice(block.indexOf(">") + 1, block.lastIndexOf("<"));
    for (const character of ["<", "\u2028", "\u2029"])
      expect(inner).not.toContain(character);
    expect(JSON.parse(inner)).toEqual({ path: "p", status: 200, answer });
  });
});
