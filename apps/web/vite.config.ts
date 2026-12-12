import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { Plugin } from "vite";
import { configDefaults, defineConfig } from "vitest/config";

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
        // Code reachable through static imports of the entry loads on every
        // screen. Keep it together while leaving route-only imports lazy.
        manualChunks(id, graph) {
          if (id.endsWith(BOOT)) return undefined;
          // A Set visits newly added importers once, including in cycles.
          const importers = new Set([id]);
          for (const importer of importers) {
            const info = graph.getModuleInfo(importer);
            if (info?.isEntry) return "app-start";
            for (const parent of info?.importers ?? []) importers.add(parent);
          }
        },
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
        },
      },
    ],
  },
});
