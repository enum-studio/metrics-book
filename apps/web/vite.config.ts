import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { Plugin } from "vite";
import { configDefaults, defineConfig } from "vitest/config";
import { chunkGroups } from "./src/chunk-groups";

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

/**
 * Writes `<file>.br` and `<file>.gz` beside each script, stylesheet and SVG
 * the build emits, so the api sends them compressed without spending CPU per
 * request or at start (apps/api/src/spa/spa.ts). Brotli at its densest is too
 * slow for a request; at build time it costs seconds once. A copy is kept
 * only when it is smaller than the file.
 */
function precompress(): Plugin {
  return {
    name: "precompress-assets",
    apply: "build",
    async writeBundle(options, bundle) {
      const dir = options.dir ?? "dist";
      await Promise.all(
        Object.keys(bundle)
          .filter((name) => /\.(js|css|svg)$/.test(name))
          .map(async (name) => {
            const body = await readFile(join(dir, name));
            const [br, gz] = await Promise.all([
              brotli(body, {
                params: {
                  [constants.BROTLI_PARAM_QUALITY]: 11,
                  [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
                },
              }),
              gzipped(body, { level: 9 }),
            ]);
            if (br.length < body.length)
              await writeFile(join(dir, `${name}.br`), br);
            if (gz.length < body.length)
              await writeFile(join(dir, `${name}.gz`), gz);
          }),
      );
    },
  };
}

const BOOT = "/src/boot.ts";
const PAGE = "/src/pages/page.tsx";
/** The modules a page's blocks load on first use (pages/blocks/renderers.ts). */
const RENDERERS = {
  line: "/src/charts/line.tsx",
  markdown: "/src/catalog/markdown/markdown.tsx",
  custom: "/src/pages/blocks/custom/index.tsx",
};
/** The id of the HTML's list of a page screen's code (src/boot.ts reads it). */
const PAGE_CODE_ID = "mb-page-code";

type Bundle = NonNullable<
  Parameters<
    Extract<Plugin["transformIndexHtml"], (...args: never[]) => unknown>
  >[1]["bundle"]
>;

/**
 * A page screen's code that the app's own entry does not load, scripts and
 * styles: the page route's chunk and every chunk it imports, and each
 * renderer's beyond that. The app asks for the first once its entry has run
 * and for a renderer once the page's definition is in; boot.ts starts both
 * as the HTML arrives, a renderer only when the carried definition uses it.
 */
function pageCode(bundle: Bundle): Record<string, string[]> {
  const chunks = Object.values(bundle).filter(
    (output) => output.type === "chunk",
  );
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const closure = (start: string[]) => {
    const seen = new Set(start);
    for (const name of seen)
      for (const imported of byName.get(name)?.imports ?? [])
        seen.add(imported);
    return seen;
  };
  const chunkOf = (module: string) => {
    // The chunk a dynamic import of the module loads: its own, or the
    // shared one the bundler put it in.
    const chunk =
      chunks.find((each) => each.facadeModuleId?.endsWith(module) === true) ??
      chunks.find((each) => each.moduleIds.some((id) => id.endsWith(module)));
    if (chunk === undefined)
      throw new Error(`The build has no chunk for ${module}.`);
    return chunk.fileName;
  };
  const files = (names: Iterable<string>) => {
    const code = [...names];
    const styles = code.flatMap((name) => [
      ...(byName.get(name)?.viteMetadata?.importedCss ?? []),
    ]);
    return [...code, ...new Set(styles)].map((name) => `/${name}`);
  };
  const loaded = closure(
    chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName),
  );
  const page = [...closure([chunkOf(PAGE)])].filter(
    (name) => !loaded.has(name),
  );
  for (const name of page) loaded.add(name);
  return {
    page: files(page),
    ...Object.fromEntries(
      Object.entries(RENDERERS).map(([renderer, module]) => [
        renderer,
        files(
          [...closure([chunkOf(module)])].filter((name) => !loaded.has(name)),
        ),
      ]),
    ),
  };
}

/**
 * Loads the boot script first, before the app's own: it can start the open
 * page's read while the app downloads (src/boot.ts). A script of its own,
 * not inline, so the api's CSP stays 'self'.
 */
function bootFirst(): Plugin {
  return {
    name: "metrics-book:boot-first",
    enforce: "post",
    transformIndexHtml(_html, context) {
      const chunk = Object.values(context.bundle ?? {}).find(
        (output) =>
          output.type === "chunk" &&
          output.isEntry &&
          output.facadeModuleId?.endsWith(BOOT) === true,
      );
      if (context.bundle !== undefined && chunk === undefined)
        throw new Error(`The build has no chunk for ${BOOT}.`);
      return [
        // Before the boot script, so it is in the document when that runs.
        ...(context.bundle === undefined
          ? []
          : [
              {
                tag: "script",
                attrs: { type: "application/json", id: PAGE_CODE_ID },
                children: JSON.stringify(pageCode(context.bundle)),
                injectTo: "head-prepend" as const,
              },
            ]),
        {
          tag: "script",
          attrs: {
            type: "module",
            async: true,
            src: chunk === undefined ? BOOT : `/${chunk.fileName}`,
          },
          injectTo: "head-prepend",
        },
      ];
    },
  };
}

/**
 * Runs the app's own script as soon as it arrives, as the boot script does,
 * not once the whole document has: a person's HTML ends with the page's
 * definition (apps/api/src/spa/page-inline.ts), and a deferred script would
 * wait for it even when the tab keeps the page's answers. The app waits for
 * #root, the style sheets and the definition itself (src/app-ready.ts,
 * pages/page-inline.ts).
 */
function asyncEntry(): Plugin {
  return {
    name: "metrics-book:async-entry",
    enforce: "post",
    transformIndexHtml(html) {
      const scripts = html.match(/<script type="module"[^>]*>/g) ?? [];
      if (scripts.length === 0)
        throw new Error("index.html has no module script to start the app.");
      // Only scripts with a src: an inline module, such as the dev server's
      // React preamble, keeps running before the app.
      return html.replace(
        /<script type="module"(?=[^>]*\ssrc=)(?![^>]*\sasync[\s>=])/g,
        '<script type="module" async',
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), bootFirst(), asyncEntry(), precompress()],
  // No asset inlined as a data: URL, so the api's CSP needs nothing but 'self'.
  build: {
    assetsInlineLimit: 0,
    rolldownOptions: {
      // The boot script is an entry of its own, so nothing else joins it.
      input: { index: "index.html", boot: `.${BOOT}` },
      output: {
        // Every file is a request the api answers in turn, beside the open
        // page's read: a page screen loads a few chunks, not one per shared
        // module (GROUPS).
        codeSplitting: { groups: chunkGroups(BOOT, PAGE, RENDERERS) },
      },
    },
  },
  test: {
    environment: "jsdom",
    // Vitest empties CSS it does not process, a ?raw import too; the custom
    // block frame writes kit.css's text, so its tests read the real one.
    css: { include: [/packages\/kit\/kit\.css/] },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          // A full run shares the machine with every other suite, as the api's
          // tests do: a slow first draw is not a failure.
          testTimeout: 60_000,
          expect: { poll: { timeout: 20_000 } },
          setupFiles: ["./src/test-setup.ts"],
          include: [
            "src/**/*.test.{ts,tsx}",
            "src/**/*_security_test.{ts,tsx}",
            "scripts/**/*.test.ts",
          ],
          exclude: [...configDefaults.exclude, "**/*.stack.test.{ts,tsx}"],
        },
      },
      {
        extends: true,
        test: {
          name: "stack",
          globalSetup: ["./scripts/stack-global-setup.ts"],
          include: [
            "src/**/*.stack.test.{ts,tsx}",
            "scripts/**/*.stack.test.ts",
          ],
          fileParallelism: false,
          // Stopping a whole stack takes longer than Vitest's ten seconds
          // where the machine is busy, and says nothing about the screens.
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
