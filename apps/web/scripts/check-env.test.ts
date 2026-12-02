import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  htmlVariableReads,
  ranDirectly,
  viteVariableReads,
} from "./check-env.ts";

function source(files: Record<string, string>): string {
  const folder = mkdtempSync(join(tmpdir(), "mb-web-src-"));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(folder, name, ".."), { recursive: true });
    writeFileSync(join(folder, name), body);
  }
  return folder;
}

describe("viteVariableReads", () => {
  it("finds every spelling that builds a VITE_ variable into the bundle", () => {
    const folder = source({
      "a.ts": "const url = import.meta.env.VITE_API_URL;",
      "deep/b.tsx": 'const key = import.meta.env["VITE_KEY"];',
      "c.js": "const { VITE_TOKEN } = import.meta.env;",
      "d.ts": "fetch(import.meta.env . VITE_X);",
    });
    expect(viteVariableReads(folder).toSorted()).toEqual([
      `${folder}/a.ts:1`,
      `${folder}/c.js:1`,
      `${folder}/d.ts:1`,
      `${folder}/deep/b.tsx:1`,
    ]);
  });

  it("lets the build's own flags through, and the source as it is today", () => {
    const folder = source({
      "a.ts": "if (import.meta.env.DEV) console.log('dev');",
      "b.css": ".x { content: 'import.meta.env.VITE_'; }",
    });
    expect(viteVariableReads(folder)).toEqual([]);
    expect(
      viteVariableReads(join(fileURLToPath(import.meta.url), "../../src")),
    ).toEqual([]);
  });

  it("finds a read that a line break splits, on the line it starts", () => {
    const folder = source({
      "a.ts": "const a = 1;\nconst url = import.meta\n  .env\n  .VITE_API_URL;",
      "b.ts": "const key = import.meta.env\n  .VITE_KEY;",
      "c.ts": "const all = import\n  .meta\n  .env;",
      "d.ts": "if (import.meta.env\n  .DEV) console.log('dev');",
    });
    expect(viteVariableReads(folder).toSorted()).toEqual([
      `${folder}/a.ts:2`,
      `${folder}/b.ts:1`,
      `${folder}/c.ts:1`,
    ]);
  });
});

describe("viteVariableReads and comments", () => {
  it("finds a read that a comment sits inside, on the line it starts", () => {
    const folder = source({
      "a.ts": "const a = import.meta/**/.env.VITE_A;",
      "d.ts": "const x = 1;\nconst d = import.meta // x\n .env.VITE_D;",
      "e.ts": "const e = import.meta/* one\ntwo */.env.VITE_E;",
      "f.ts":
        'const url = "https://x.example"; const f = import.meta.env.VITE_F;',
    });
    expect(viteVariableReads(folder).toSorted()).toEqual([
      `${folder}/a.ts:1`,
      `${folder}/d.ts:2`,
      `${folder}/e.ts:1`,
      `${folder}/f.ts:1`,
    ]);
  });

  it("lets a comment that only mentions the read through", () => {
    const folder = source({
      "a.ts": "// never import.meta.env.VITE_X\n/* import.meta.env.VITE_Y */",
    });
    expect(viteVariableReads(folder)).toEqual([]);
  });
});

describe("htmlVariableReads", () => {
  it("finds a %VITE_ variable in index.html, and passes the page as it is today", () => {
    const folder = source({
      "index.html": '<title>x</title>\n<meta content="%VITE_KEY%">',
    });
    expect(htmlVariableReads(join(folder, "index.html"))).toEqual([
      `${folder}/index.html:2`,
    ]);
    expect(
      htmlVariableReads(
        join(fileURLToPath(import.meta.url), "../../index.html"),
      ),
    ).toEqual([]);
  });
});

describe("ranDirectly", () => {
  it("fails, rather than skipping the check, when import.meta.main is undefined", () => {
    expect(ranDirectly(true)).toBe(true);
    expect(ranDirectly(false)).toBe(false);
    expect(() => ranDirectly(undefined)).toThrow("import.meta.main");
  });
});
