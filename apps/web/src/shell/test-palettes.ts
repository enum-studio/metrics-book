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

/** The head of a test page in the look the ecommerce template ships, which the
 * sample shop and the public demo wear: its palette.css and look.css, with the
 * fonts written into the CSS because no api serves them, and the settings that
 * sample-look.fixture.ts hands the app. */
export function sampleLook(): string {
  const script = [
    "import base64, json",
    "from metrics_book.brand import look_css",
    "from metrics_book.brand.look import with_defaults",
    "from metrics_book.palettes.render import stylesheet",
    "from metrics_book.palettes.resolve import resolve",
    "from metrics_book.templates.library import find_template",
    "from metrics_book.templates.look import load_look",
    "template = find_template('ecommerce')",
    "look = load_look(template)",
    "files = {name.removeprefix('brand/'): path.read_bytes()",
    "  for name, path in look.files.items()",
    "  if name.startswith('brand/') and path.suffix != '.LICENSE'}",
    "palette = resolve(look.palette, template.root / 'look')",
    "css = look_css.stylesheet(look.brand, files, palette)",
    "for name, content in files.items():",
    "  data = base64.b64encode(content).decode()",
    "  css = css.replace(f'/brand/{name}', f'data:font/woff2;base64,{data}')",
    "settings = with_defaults(look.brand)",
    "components = {k: v for k, v in settings['components'].items() if k != 'sign_in'}",
    "settings = {'density': settings['density'], 'components': components}",
    "print(json.dumps({'css': stylesheet(palette) + css, 'settings': settings}))",
  ].join("\n");
  const output = execFileSync("uv", ["run", "python", "-c", script], {
    cwd: repository,
    encoding: "utf8",
  });
  const { css, settings } = JSON.parse(output) as {
    css: string;
    settings: unknown;
  };
  return `<style>${css}</style><script type="application/json" id="sample-look">${JSON.stringify(settings)}</script>`;
}
