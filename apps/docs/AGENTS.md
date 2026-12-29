# apps/docs: the documentation

The docs, one Astro Starlight site with `base: "/docs"`. A running stack
serves this build at `/docs`; `apps/site` builds it with `MB_DOCS_SITE=1`
and copies it under metricsbook.io's `/docs/`. The landing page is
`apps/site`.

## Where things go

```
src/content/docs/               every docs page; the folder is the URL under /docs/
src/styles/theme.css            the shared look (packages/tokens) under Starlight's names
src/styles/docs.css             Starlight's parts in the site's look: sidebar, text, tables, asides, search
ec.config.mjs                   code blocks; src/code-theme.mjs reads their colours from tokens.css
src/components/                 Starlight overrides and the cost tables
src/components/Head.astro       the round corners; on the public build, the page's schema.org data
src/components/PageTitle.astro  each page's title and description; the front page's hero
src/components/DocsHome.astro   the front page's ways in, built from the sidebar
src/components/Public*.astro    the public build's header, footer and phone menu foot: apps/site's own SiteHeader and SiteFooter
src/components/Theme*.astro     the public build's theme provider and select, apps/site's: light unless the reader picks dark
src/light-by-default.mjs        which builds open light (the public one), and the step that writes light over Starlight's data-theme="dark"
src/components/Bill*.astro      the cost page's calculator and bill card, with src/lib/bill*.ts; Position.astro, its chart
src/unlink-repository.mjs       drops the pages' links to the repository while it is private
src/site.ts                     PUBLIC_SITE: the public build's extras
src/data/cost-comparison.json   every price, with its source, and the cost cases
src/lib/costs.ts                the cost arithmetic; the cost page, the landing page and `pnpm costs` use it
astro.config.mjs                the overrides, the GitHub links once the repository is public
src/sidebar.mjs                 the sidebar, in docs.secoda.co's order; llms.txt reads it too
src/lib/llms.ts                 llms.txt, llms-full.txt and every page's .md copy
```

The public copy wears metricsbook.io's header and footer, imported from
`apps/site/src/components/`; a header or footer change there shows on every
docs page. A deployment's copy keeps Starlight's header. Whether any copy
links the repository is `REPOSITORY_PUBLIC` in `apps/site/src/links.ts`;
`apps/site/src/pages/test_docs_markup.py` holds the built pages to it.

A new docs page also needs its line in the sidebar, `src/sidebar.mjs`, which
follows docs.secoda.co's order. Every page keeps its URL when it moves group.
`/docs/llms.txt`, `/docs/llms-full.txt` and each page's `.md` copy are built
from the same sidebar and the pages' sources (`src/lib/llms.ts`).

A versioned release build sets `MB_DOCS_BASE=/docs/<version>`. It rewrites
internal `/docs/` links under that base and shows a banner linking to the
latest docs. The public build leaves this unset and serves `/docs/`.

## Build and look

```bash
pnpm --filter @metrics-book/site build      # the whole site, docs included, in apps/site/dist
pnpm --filter @metrics-book/docs build      # the docs alone, as a deployment serves them
pnpm --filter @metrics-book/docs test       # the cost arithmetic
```

Check every change at 390 px and 1440 px wide, in light and dark.
`apps/site/src/pages/test_docs_layout.py` holds the built pages to the
layout: a page head on every page, the front page's ways in, token code
colours, and no edit link while the repository is private. The content cache
in `node_modules/.astro` misses a change to `ec.config.mjs`; remove it once.

`astro:content` is declared in `.astro/types.d.ts`, which Astro generates and
git ignores. On a fresh checkout, run `pnpm --dir apps/docs exec astro sync`
before `tsc` or ESLint reads the docs. `mb check` runs it as the check
`astro_sync apps/docs` (and `astro_sync apps/site`), and tsc and eslint wait
for it.

## Rules

- The look is `packages/tokens`, shared with Power BI Metrics Book. A colour,
  size or radius changes there, never in this app's CSS.
- A page says only what is true today. Something designed but not built says
  so, and links to `/docs/changelog/`.
- Docs prose: the point first, one idea per sentence, straight quotes, no em
  or en dashes.
- A price changes only in `cost-comparison.json`, with its source URL, the
  quote as shown and a new `read_on` date. Every number on the site that
  depends on it is computed from that file.
- `reference/cli/refusal-codes.md` is read by
  `apps/cli/tests/agent_first/test_refusal_codes.py`; move it and the test
  breaks.
