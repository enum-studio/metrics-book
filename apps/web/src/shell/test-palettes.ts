import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

/** Each core palette's palette.css, as the api serves it, by palette name. */
export function corePalettes(): Record<string, string> {
  const script = [
    "import json",
    "from metrics_book.palettes.render import stylesheet",
    "from metrics_book.palettes.resolve import CORE, resolve",
    "print(json.dumps({f.stem: stylesheet(resolve(f.stem))",
    "  for f in sorted(CORE.glob('*.yml'))}))",
  ].join("\n");
  const output = execFileSync("uv", ["run", "python", "-c", script], {
    cwd: repository,
    encoding: "utf8",
  });
  return JSON.parse(output) as Record<string, string>;
}
