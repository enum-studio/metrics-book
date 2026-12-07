# packages/kit

`@metrics-book/kit`: the design kit's components, the Metrics Book half of
the look (docs/specs/2026-12-07-design-kit.md, K2 and K3).
`@enum-studio/tokens` stays the half shared with Power BI Metrics Book.

## What is here

- `kit.css`: the twelve components, written only in `--mb-` tokens and drawn
  as the app draws them. `mb fmt` writes it into every report as the kit
  block.
- `components.yml`: the manifest. `mb help components` is written from it
  (`apps/cli/scripts/sync_components_topic.py`), and `mb kit components`
  reads it.
- `kit.test.ts`: the 12 KB minified budget, no `url()` or `@import`, tokens
  where a token belongs, and a manifest that matches the stylesheet.

## Rules here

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
