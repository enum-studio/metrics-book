import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { unlinkRepository } from "./unlink-repository.mjs";

const REPOSITORY = "https://github.com/enum-studio/metrics-book";

const link = (href: string, words: string) => ({
  type: "element",
  tagName: "a",
  properties: { href },
  children: [{ type: "text", value: words }],
});

it("keeps the words of a link to the repository and drops the link", () => {
  const tree = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "p",
        properties: {},
        children: [
          link(`${REPOSITORY}/blob/main/LICENSE`, "Apache License 2.0"),
          link(`${REPOSITORY}.git`, "clone"),
          link(REPOSITORY, "the repository"),
          link(`${REPOSITORY}-jobs`, "another repository"),
          link("https://github.com/dlt-hub/dlt", "dlt"),
          link("/docs/quickstart/", "Quickstart"),
        ],
      },
    ],
  };
  unlinkRepository(REPOSITORY)(tree);
  expect(tree.children[0]?.children).toEqual([
    { type: "text", value: "Apache License 2.0" },
    { type: "text", value: "clone" },
    { type: "text", value: "the repository" },
    link(`${REPOSITORY}-jobs`, "another repository"),
    link("https://github.com/dlt-hub/dlt", "dlt"),
    link("/docs/quickstart/", "Quickstart"),
  ]);
});

it("takes the repository's address only from apps/site's links", () => {
  const config = readFileSync(
    new URL("../astro.config.mjs", import.meta.url),
    "utf8",
  );
  expect(config).toContain('from "../site/src/links.ts"');
  expect(config).not.toContain("enum-studio/metrics-book");
});
