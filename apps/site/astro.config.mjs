import mdx from "@astrojs/mdx";
import { defineConfig } from "astro/config";

// The landing page at the root of metricsbook.io. The docs are a separate
// build (apps/docs) that scripts/build.mjs copies to dist/docs, so this
// project holds no page under /docs.
export default defineConfig({
  site: "https://metricsbook.io",
  outDir: "dist",
  trailingSlash: "always",
  devToolbar: { enabled: false },
  // Code in one colour, as in the site's other samples.
  markdown: { syntaxHighlight: false },
  // Straight quotes, as everywhere else on the site.
  integrations: [mdx({ smartypants: false })],
});
