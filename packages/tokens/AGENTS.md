# packages/tokens

`@enum-studio/tokens`: the one look Power BI Metrics Book and Metrics Book
share. It implements Enum Studio's brand (one mark, Inter and IBM Plex
Mono, the bottle green `#1f4a3a`, dark green `#8fc1a6` on `#111416`) as
CSS custom properties. It is built here, in its final shape, until it moves
to a home of its own; moving it is a move and a publish.

## What is here

- `tokens.css`: the light values on `:root`; the dark values under
  `prefers-color-scheme: dark` and `[data-theme="dark"]`.
- `theme.css`: Tailwind 4 `@theme`, mapping the tokens to utilities.
- `prose.css`: reading text in the docs' look, scoped to `.prose`: headings,
  links, lists, inline code, quotes, tables, `.callout` (the grey panel for
  a block that is not a quote) and `.panel` (a grey card for a figure a
  product draws). Each rule skips `.not-content`. The docs site's pages and
  the app's guides both wear it.
- `fonts.css`: Inter (variable, with its optical-size axis) and IBM Plex
  Mono, self-hosted.
- `mark.svg` (`currentColor`, coloured with `--mark`) and `tile.svg`, the favicon tile.
- `contrast.test.ts`: every text pair at 4.5:1 or more, in both themes.

## Rules here

- The type sizes, the 4px spacing scale, the radii and the shell widths
  are shared across products.
- A product sets only its name beside the mark, nothing else of its own.
  A colour or size one product needs is a token for both, or it is not
  added.
- A change to the look is one pull request here and one version bump in
  each product. It is never patched in an app's own CSS.
- No font, image or script from a third-party host.

## Check

```bash
pnpm --filter @enum-studio/tokens test
```
