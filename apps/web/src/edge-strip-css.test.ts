import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "styles.css"),
  "utf8",
).replace(/\/\*[^]*?\*\//g, (comment) => " ".repeat(comment.length));

/** The preludes of every block that encloses the character at `at`. */
function enclosing(at: number) {
  const open: string[] = [];
  let start = 0;
  for (let i = 0; i < at; i++) {
    if (css[i] === "{") {
      open.push(css.slice(start, i).trim());
      start = i + 1;
    } else if (css[i] === "}") {
      open.pop();
      start = i + 1;
    } else if (css[i] === ";") start = i + 1;
  }
  return open;
}

it("fades the edge strip only where scroll timelines exist", () => {
  let found = 0;
  for (const match of css.matchAll(
    /^\s+(mask-image|animation|animation-timeline):/gm,
  )) {
    const blocks = enclosing(match.index);
    if (blocks.at(-1) !== ".edge-strip") continue;
    found += 1;
    expect(blocks).toContain("@supports (animation-timeline: scroll())");
  }
  expect(found).toBe(3);
});
