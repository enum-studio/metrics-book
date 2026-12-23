// @vitest-environment node
import { ESLint } from "eslint";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * A template reads the contract, the icons and its own folder
 * (docs/specs/2026-12-23-parts-and-templates.md, D3): the lint refuses the
 * rest, and nothing the folder imports leads further.
 */

const folder = import.meta.dirname;
const repository = resolve(folder, "../../../../..");
const sources = readdirSync(folder).filter(
  (file) => /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file),
);

async function refusals(code: string) {
  const eslint = new ESLint({ cwd: repository });
  const [result] = await eslint.lintText(code, {
    filePath: resolve(folder, "side.tsx"),
  });
  return (result?.messages ?? [])
    .map(({ ruleId }) => ruleId)
    .filter((rule) => rule?.startsWith("no-restricted"));
}

describe("the border of a navigation template", () => {
  it.each([
    'import { api } from "../../api/client";',
    'import { useQuery } from "@tanstack/react-query";',
    'import { Link } from "@tanstack/react-router";',
    'import "../navigation.css";',
    'import { navObject } from "../nav-contract/nav-object";',
    'export const load = () => import("../page");',
    'export * from "../page";',
  ])("refuses %s", async (code) => {
    expect(await refusals(code)).toEqual(["no-restricted-syntax"]);
  });

  it.each(["self.fetch('/x')", "new Image()", "open('/x')", "top?.focus()"])(
    "refuses the other name %s",
    async (code) => {
      expect(await refusals(`export const run = () => ${code};`)).toEqual([
        "no-restricted-globals",
      ]);
    },
  );

  it("refuses a link of its own", async () => {
    expect(
      await refusals(
        'export const Out = () => <a href="https://example.com">x</a>;',
      ),
    ).toEqual(["no-restricted-syntax"]);
  });

  it("refuses a call and a store", async () => {
    expect(
      await refusals(
        'export const run = () => { localStorage.clear(); void fetch("/x"); };',
      ),
    ).toEqual(["no-restricted-globals", "no-restricted-globals"]);
  });

  it("leads nowhere past the contract's types and words", () => {
    const reached = new Set<string>();
    const outside = new Set<string>();
    const follow = (file: string) => {
      if (reached.has(file)) return;
      reached.add(file);
      const imports = readFileSync(file, "utf8").matchAll(
        /^(?:import|export)\s(?:[^;]*?\sfrom\s)?"([^"]+)";/gmu,
      );
      for (const [, from = ""] of imports) {
        if (!from.startsWith(".")) {
          outside.add(from);
          continue;
        }
        const base = resolve(dirname(file), from);
        const found = [`${base}.ts`, `${base}.tsx`].find(existsSync);
        if (found === undefined) throw new Error(`${file} imports ${from}`);
        follow(found);
      }
    };
    for (const file of sources) follow(resolve(folder, file));
    expect([...outside].toSorted()).toEqual(["lucide-react", "react"]);
    expect(
      [...reached]
        .map((file) => relative(folder, file))
        .filter((file) => file.startsWith(".."))
        .toSorted(),
    ).toEqual(["../nav-contract/types.ts", "../nav-contract/words.ts"]);
  });
});
