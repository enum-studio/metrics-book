/// <reference types="node" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  new URL("./tokens.css", import.meta.url),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

function block(selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`tokens.css has no block for ${selector}`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return new Map(
    [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [
      m[1] ?? "",
      (m[2] ?? "").trim(),
    ]),
  );
}

const ROUND = ':root:where([data-corners="round"])';

describe("corners", () => {
  it("keeps today's square values on :root, so a product that sets nothing is unchanged", () => {
    const root = block(":root");
    expect(root.get("--radius-control")).toBe("5px");
    expect(root.get("--radius-card")).toBe("var(--radius-sheet)");
    expect(root.get("--radius-sheet")).toBe("7px");
    expect(root.get("--radius-pill")).toBe("9999px");
  });

  it("rounds controls to 10px, cards to 14px and sheets to 18px under data-corners=round", () => {
    expect(Object.fromEntries(block(ROUND))).toEqual({
      "--radius-control": "10px",
      "--radius-card": "14px",
      "--radius-sheet": "18px",
    });
  });

  it("changes only radii that :root declares", () => {
    const root = block(":root");
    expect([...block(ROUND).keys()].filter((name) => !root.has(name))).toEqual(
      [],
    );
  });
});
