// @ts-check
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { COUNTER, GITHUB, repositoryLink } from "../site/src/links.ts";
import { themeComponents, themeIntegrations } from "./src/light-by-default.mjs";
import { rewriteDocsLinks } from "./src/rewrite-base.mjs";
import { configuredBase, docsBase } from "./src/base.mjs";
import { SIDEBAR } from "./src/sidebar.mjs";
import { unlinkApp } from "./src/unlink-app.mjs";
import { unlinkRepository } from "./src/unlink-repository.mjs";

// The repository's address once it is public. Until then, apps/site's one
// switch keeps every build of the docs from linking it: no GitHub icon, no
// edit link, and the pages' own links to it lose their link.
const repository = repositoryLink();

// Set by apps/site's build: the docs as metricsbook.io serves them, with the
// site's address and the extras in src/site.ts. Unset, the build is the copy
// the api serves inside every deployment.
const PUBLIC_SITE = process.env.MB_DOCS_SITE === "1";
const SITE = "https://metricsbook.io";

// The public copy's shared links show metricsbook.io's preview image, drawn
// by apps/cli/scripts/site_social.py; Starlight already sets the large card.
// A deployment's copy names no address outside itself.
const IMAGE = new URL("/og.png", SITE).href;
const IMAGE_ALT = "Metrics Book: the open-source BI platform built for agents";
/** @type {{ tag: "meta"; attrs: Record<string, string> }[]} */
const socialImage = PUBLIC_SITE
  ? [
      { tag: "meta", attrs: { property: "og:image", content: IMAGE } },
      { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
      { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
      { tag: "meta", attrs: { property: "og:image:alt", content: IMAGE_ALT } },
      { tag: "meta", attrs: { name: "twitter:image", content: IMAGE } },
      { tag: "meta", attrs: { name: "twitter:image:alt", content: IMAGE_ALT } },
    ]
  : [];

/** @type {NonNullable<NonNullable<import("astro").AstroUserConfig["markdown"]>["rehypePlugins"]>} */
const rehypePlugins = [unlinkApp];
if (!repository) rehypePlugins.push([unlinkRepository, GITHUB]);
if (process.env.MB_DOCS_BASE !== undefined)
  rehypePlugins.push([rewriteDocsLinks, process.env.MB_DOCS_BASE]);

export default defineConfig({
  ...(PUBLIC_SITE ? { site: SITE } : {}),
  // A running stack serves dist at /docs, as metricsbook.io does.
  base: configuredBase(),
  markdown: { rehypePlugins },
  outDir: "dist",
  trailingSlash: "always",
  devToolbar: { enabled: false },
  // Starlight set this itself until 0.43. src/styles/docs.css counts on its
  // styles having no weight of their own.
  scopedStyleStrategy: "where",
  integrations: [
    starlight({
      title: "Metrics Book",
      description:
        "Agent First BI: open-source BI that an AI agent builds, maintains and answers from, on one VM.",
      // The tile, served by src/pages/favicon.svg.ts, with the ICO and the
      // touch icon apps/cli/scripts/site_icons.py draws from it in public/.
      favicon: "/favicon.svg",
      head: [
        {
          tag: "link",
          attrs: {
            rel: "icon",
            href: `${docsBase()}/favicon.ico`,
            sizes: "32x32",
          },
        },
        {
          tag: "link",
          attrs: {
            rel: "apple-touch-icon",
            href: `${docsBase()}/apple-touch-icon.png`,
          },
        },
        ...socialImage,
        // The public copy counts its visitors, as metricsbook.io does. A
        // deployment's copy calls nothing outside itself.
        ...(PUBLIC_SITE
          ? [{ tag: /** @type {const} */ ("script"), content: COUNTER }]
          : []),
      ],
      customCss: ["./src/styles/theme.css", "./src/styles/docs.css"],
      ...(repository
        ? {
            social: [{ icon: "github", label: "GitHub", href: repository }],
            editLink: { baseUrl: `${repository}/edit/main/apps/docs/` },
          }
        : {}),
      // The public copy wears metricsbook.io's own header and footer, from
      // apps/site. A deployment's copy keeps Starlight's header, whose title
      // leads to the docs' front page.
      components: {
        Head: "./src/components/Head.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        PageTitle: "./src/components/PageTitle.astro",
        MarkdownContent: "./src/components/MarkdownContent.astro",
        Banner: "./src/components/Banner.astro",
        // The public copy opens light unless the reader picks dark, with
        // metricsbook.io's switch and stored choice; a deployment's copy
        // follows the system, as the product app does.
        ...themeComponents(PUBLIC_SITE),
        ...(PUBLIC_SITE
          ? {
              Header: "./src/components/PublicHeader.astro",
              Footer: "./src/components/PublicFooter.astro",
              MobileMenuFooter: "./src/components/PublicMobileMenuFooter.astro",
            }
          : {}),
      },
      // The sidebar's order and labels: src/sidebar.mjs.
      sidebar: SIDEBAR,
    }),
    ...themeIntegrations(PUBLIC_SITE),
  ],
});
