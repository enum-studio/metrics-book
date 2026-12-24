# packages/kit

`@metrics-book/kit`: the design kit's components, the Metrics Book half of
the look (docs/specs/2026-12-07-design-kit.md, K2 and K3).
`@enum-studio/tokens` stays the half shared with Power BI Metrics Book.

## What is here

- `kit.css`: the twelve components, written only in `--mb-` tokens at the
  app's sizes. Below 1024 its table is a divided list, not the app's card
  per row, because a report's table sits inside a card. `mb fmt` writes it
  into every report as the kit block.
- `components.yml`: the manifest. `mb help components` is written from it
  (`apps/cli/scripts/sync_components_topic.py`), and `mb kit components`
  reads it.
- `kit.test.ts`: the 14 KB minified budget, no `url()` or `@import`, and a
  manifest that matches the stylesheet. Tokens where a token belongs are
  the kit's own checker's to judge: `apps/cli/tests/kit/test_kit_checks.py`
  runs it over `kit.css`, so a literal has one definition.

- `promise.yml`: the names `/brand/app.css` promises an app of its own.

## Rules here

- A name added to the stylesheet goes into `promise.yml`. A name goes out of
  it only in a breaking release: `release.py check-tag` compares the file
  with the last release's.

- A component changes through the tokens and the look's variants, never
  through a project's CSS.
- Each line of `kit.css` fits 74 columns (`.prettierrc.json` here), so the
  block `mb fmt` writes inside a report's `<style>` is what prettier writes.
- A change here bumps `version` in `package.json` and `components.yml`
  together, adds the old block's digest to `EARLIER` in
  `apps/cli/src/metrics_book/kit/block.py`, and runs
  `uv run python apps/cli/scripts/sync_assets.py` and
  `uv run python apps/cli/scripts/sync_components_topic.py`.

## Check

```bash
pnpm --filter @metrics-book/kit test
```
