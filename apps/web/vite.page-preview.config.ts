import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "preview-woff2-only",
      // The pinned Chromium supports WOFF2; keep its asset contract narrow.
      generateBundle(_options, bundle) {
        for (const [name, item] of Object.entries(bundle)) {
          if (name.endsWith(".woff")) Reflect.deleteProperty(bundle, name);
          if (
            item.type === "asset" &&
            name.endsWith(".css") &&
            typeof item.source === "string"
          )
            item.source = item.source.replace(
              /,\s*url\([^)]*\.woff\)\s*format\(['"]?woff['"]?\)/g,
              "",
            );
        }
      },
    },
  ],
  base: "/page-preview/",
  build: {
    outDir: "dist/page-preview",
    emptyOutDir: true,
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: "page-preview.html",
      // It only returns its argument. Once blocks load in chunks of their own,
      // the bundler cannot see that, and would keep queries nothing here asks.
      treeshake: { manualPureFunctions: ["queryOptions"] },
    },
  },
});
