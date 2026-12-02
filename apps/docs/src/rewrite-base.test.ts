import { expect, it } from "vitest";
import { rewriteDocsLinks } from "./rewrite-base.mjs";

it("keeps archived docs links under their versioned base", () => {
  const links = ["/docs/quickstart/", "https://example.com/docs/", "/other/"];
  const tree = {
    type: "root",
    children: links.map((href) => ({
      type: "element",
      tagName: "a",
      properties: { href },
      children: [],
    })),
  };
  rewriteDocsLinks("/docs/0.1.0")(tree);
  expect(tree.children.map((node) => node.properties.href)).toEqual([
    "/docs/0.1.0/quickstart/",
    "https://example.com/docs/",
    "/other/",
  ]);
});

it("rewrites MDX component href attributes", () => {
  const tree = { attributes: [{ name: "href", value: "/docs/quickstart/" }] };
  rewriteDocsLinks("/docs/0.1.0")(tree);
  expect(tree.attributes[0].value).toBe("/docs/0.1.0/quickstart/");
});
