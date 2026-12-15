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

/** The look.css the api serves beside the Harbor palette: spacing, corners, density. */
export function coreLook(): string {
  const script = [
    "from metrics_book.brand import look_css",
    "from metrics_book.palettes.resolve import resolve",
    "print(look_css.stylesheet({}, {}, resolve('harbor')))",
  ].join("\n");
  return execFileSync("uv", ["run", "python", "-c", script], {
    cwd: repository,
    encoding: "utf8",
  });
}
