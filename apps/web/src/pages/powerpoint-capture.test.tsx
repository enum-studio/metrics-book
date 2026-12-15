import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { pageQuery, type Page } from "./data";
import { close, openAt, PAGE } from "./test-open";

// The renderer reads a drawn page with three selectors of its own. When the
// page's markup moves and they do not, every PowerPoint comes out empty.
const CAPTURE = readFileSync(
  join(
    import.meta.dirname,
    "../../../../stack/runner/src/metrics_book_runner/page_powerpoint_capture.py",
  ),
  "utf8",
);
const selector = (name: string) => {
  const found = new RegExp(`^${name} = "(.+)"$`, "mu").exec(CAPTURE)?.[1];
  if (found === undefined) throw new Error(`The capture names no ${name}`);
  return found;
};
afterEach(close);

it("draws an exported page the way the PowerPoint capture reads it", async () => {
  const sections: Page["sections"] = [
    { title: "First", blocks: [{ prose: { text: "One" } }] },
    {
      title: "Second",
      blocks: [{ prose: { text: "Two" } }, { prose: { text: "Three" } }],
    },
  ];
  await openAt("/pages/sales/overview?export=pptx", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      exports: ["pptx"],
      sections,
    });
  });
  expect(document.querySelector(selector("TITLE_SELECTOR"))?.textContent).toBe(
    PAGE.title,
  );
  const read = [...document.querySelectorAll(selector("SECTION_SELECTOR"))].map(
    (section) => [
      section.querySelector(":scope > h2")?.textContent,
      section.querySelectorAll(selector("BLOCK_SELECTOR")).length,
    ],
  );
  expect(read).toEqual([
    ["First", 1],
    ["Second", 2],
  ]);
});
