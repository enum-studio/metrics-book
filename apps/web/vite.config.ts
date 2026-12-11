import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { configDefaults, defineConfig } from "vitest/config";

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

export default defineConfig({
  plugins: [react(), tailwindcss(), bootFirst()],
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
