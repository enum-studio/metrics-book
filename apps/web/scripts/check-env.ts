/**
 * Fails the build when apps/web/src reads a VITE_ variable. Vite writes each
 * one it finds into the bundle as plain text, so a secret set at build time
 * would reach every browser; the SPA takes its settings from the api instead.
 * The env object passed whole and a computed key are refused too, since
 * either lets a VITE_ variable in under another spelling. Each file is
 * matched whole, so a line break or a comment inside the read does not hide
 * it: comments are blanked first, keeping their line breaks. index.html
 * is checked for vite's `%VITE_` replacement as well. `pnpm build` runs this
 * before vite, in the checkout and in the api image alike.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const READS_VITE_VARIABLE =
  /import\s*\.\s*meta\s*\.\s*env(?:\s*\.\s*VITE_|(?!\s*\.))/g;
const HTML_VITE_VARIABLE = /%VITE_/g;
const CODE = /\.[cm]?[jt]sx?$/;

/**
 * The source with its line and block comments removed and their line breaks
 * kept, so a comment between the tokens of a read cannot hide it and a match
 * still reports its own line. Quoted text is skipped whole, so a double slash
 * in a URL string starts no comment.
 */
function withoutComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i] ?? "";
    const next = text[i + 1];
    if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
    } else if (char === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += text.slice(i, stop).replaceAll(/[^\n]/g, "");
      i = stop;
    } else if (char === '"' || char === "'" || char === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== char) {
        if (text[j] === "\\") j += 1;
        else if (text[j] === "\n" && char !== "`") break;
        j += 1;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += char;
      i += 1;
    }
  }
  return out;
}

/** Each `file:line` where the pattern starts a match in the file. */
function matchedLines(
  path: string,
  pattern: RegExp,
  prepare: (text: string) => string = (text) => text,
): string[] {
  const text = prepare(readFileSync(path, "utf8"));
  return Array.from(
    text.matchAll(pattern),
    (match) =>
      `${path}:${String(text.slice(0, match.index).split("\n").length)}`,
  );
}

/** Each `file:line` under the folder that reads a VITE_ variable. */
export function viteVariableReads(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && CODE.test(entry.name))
    .flatMap((entry) =>
      matchedLines(
        join(entry.parentPath, entry.name),
        READS_VITE_VARIABLE,
        withoutComments,
      ),
    );
}

/** Each `file:line` of the page where vite would write a VITE_ variable in. */
export function htmlVariableReads(page: string): string[] {
  return matchedLines(page, HTML_VITE_VARIABLE);
}

/**
 * Whether this file was run rather than imported. A Node without
 * import.meta.main would otherwise skip the check and let the build go on.
 */
export function ranDirectly(main: boolean | undefined): boolean {
  if (main === undefined)
    throw new Error(
      "import.meta.main is undefined, so this check cannot tell it was run. Build with Node 24.2 or later.",
    );
  return main;
}

if (ranDirectly(import.meta.main)) {
  const found = [
    ...viteVariableReads(fileURLToPath(new URL("../src", import.meta.url))),
    ...htmlVariableReads(
      fileURLToPath(new URL("../index.html", import.meta.url)),
    ),
  ];
  if (found.length > 0) {
    console.error(
      `These lines read import.meta.env beyond its named flags (DEV, PROD, MODE), or write %VITE_ into index.html, which would build a VITE_ variable into the bundle. Read the setting from the api instead:\n${found.join("\n")}`,
    );
    process.exit(1);
  }
}
