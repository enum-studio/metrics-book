// @vitest-environment node
import { fileURLToPath } from "node:url";
import { build, type Rolldown } from "vite";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));

/**
 * The isolated renderer's build, as vite.page-preview.config.ts makes it: its
 * script, and every import its entry reaches, lazy ones and those the bundler
 * later drops included.
 */
async function preview() {
  const imports: { from: string; to: string }[] = [];
  const built = (await build({
    root,
    configFile: `${root}/vite.page-preview.config.ts`,
    logLevel: "error",
    build: { write: false },
    plugins: [
      {
        name: "preview-imports",
        buildEnd() {
          for (const from of this.getModuleIds()) {
            const module = this.getModuleInfo(from);
            for (const to of [
              ...(module?.importedIds ?? []),
              ...(module?.dynamicallyImportedIds ?? []),
            ])
              imports.push({ from, to });
          }
        },
      },
    ],
  })) as Rolldown.RolldownOutput;
  const script = built.output
    .flatMap((item) => (item.type === "chunk" ? [item.code] : []))
    .join("\n");
  return { script, imports };
}

let built: ReturnType<typeof preview> | undefined;
const builtOnce = () => (built ??= preview());

// The renderer's browser draws one page and its one read. A shell, person or
// settings route in its bundle means a block imported a query of the app
// shell; report_previews_security_test.py holds the built bundle to the same.
it("keeps the app shell's routes out of the page preview bundle", async () => {
  const { script } = await builtOnce();
  const found = [
    "/api/v1/shell",
    "/api/v1/me",
    "/api/v1/apps",
    "/admin/people",
    "/admin/access",
    "/settings/connections",
  ].filter((route) =>
    new RegExp(`["\`]${route.replaceAll("/", "\\/")}["\`/]`, "u").test(script),
  );
  expect(found).toEqual([]);
}, 60_000);

/*
 * The bridge to a company's own app: what frames it, answers it, asks it or
 * holds its token. All of src/apps but the menu's shapes (contract.ts), the app
 * view but its still form, and what a block asks an app with. The renderer
 * reaches no app, so it carries none of this: a block takes its live side from
 * blocks/live-side.ts, which only the app's own screens fill in.
 */
const BRIDGE =
  /\/src\/(?:apps\/(?!contract\.ts$)|pages\/blocks\/(?:app-view\/(?!still\.tsx$)|table\/live-(?:ask|parts)\.|live-side-app\.))/u;

it("imports no module of the bridge to an app", async () => {
  const { imports } = await builtOnce();
  const short = (id: string) => id.slice(id.indexOf("/src/") + 1);
  // The walk reached the app view's block, so it reached the blocks.
  expect(
    imports.some(({ to }) => to.endsWith("/blocks/app-view/still.tsx")),
  ).toBe(true);
  expect(
    imports
      .filter(({ to }) => BRIDGE.test(to))
      .map(({ from, to }) => `${short(from)} imports ${short(to)}`),
  ).toEqual([]);
}, 60_000);
