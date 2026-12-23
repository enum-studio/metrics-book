# Give pages a look of your own: styles.css

`styles.css`, at the project's root beside `shell.yml`, holds classes of your own in
plain CSS. A page, a section, a block, or a layout's row, column or part takes
one with `class: <name>`, or a list of up to three. Colours, fonts and corners
for every page stay in the brand (`mb help brand`).

```yaml
# pages/finance/month_end.yml
sections:
  - title: Where we landed
    class: summary-panel
    blocks:
      - kpi_tiles: { metrics: [net_revenue], class: headline }
```

```css
/* styles.css */
.summary-panel {
  padding: var(--mb-space-4);
  border-radius: var(--mb-radius-card);
  background: var(--mb-sunken);
}
.headline .mb-kpi-value {
  font-size: var(--mb-type-display);
}
```

```bash
mb check --json    # refuses what is below with line, value, rule and suggestion
mb styles --json   # each class, where it is used, and what it changes of the kit
mb dev up --json   # look at 375, 768, 1280 and 1920, light and dark
```

A class of the kit needs no rule: `mb-card` is a block's surface, border and
corners, and `mb-panel` the one grey. A layout's row may also be `mb-bar`, the
slim bar. No other kit class can be given with `class:`.

## Rules

- A selector starts with a class of your own: a lower case letter and up to 31
  letters, digits, `_` or `-`, not starting with `mb-`. After it may come kit
  classes, the hooks below, elements, states, and the space, `>`, `+` and `~`
  between them. No id, no `::before`, no other attribute.
- A size, a space, a corner, a shadow, a font and a time are tokens
  (`mb help kit`), and a colour is a palette role on a property that takes it.
- Text stands at 4.5:1 on its ground, light and dark, in the project's
  palette. A ground must carry the core's own inks too, unless the rule names one
  run of text and sets its colour. A colour with no ground in its own rule is
  measured on the page's, and a state or a width with what the element has at rest.
  A rule for a button, a change, a status, or whatever `*` finds, that sets a ground
  or an ink sets both.
- A box takes `grid-column: span N`, never a row or a line of its own, and is as
  high as what it holds.
- `@media` is `print`, `(width < 640px)`, `(width < 1024px)`, `(width >= 1024px)`. No other
  at-rule.
- No `!important`, `calc()`, `min()`, `max()`, `clamp()`, `url()`, fallback in
  `var()`, custom property of your own, rule inside a rule, or backslash. A
  character outside plain ASCII stands only in a comment.
- At most `styles.max_bytes` of `conventions.yml`, 64 KiB unless you raise it, and
  40 selectors and 60 declarations a rule.

The core serves the file as it read it, comments left out, to pages and their
exports alone. It never reaches the menu, the sign-in page or what is sealed: a
masked or withheld value, a failure, the freshness, an export's filter line, a
figure's `where` words, dialogs, and the buttons that step through a presentation.

## Filter chips

A chip takes a border, corners, padding, a font and an icon size. Its ink and
ground are two properties, and a rule that sets one sets both. `color` and
`background` do nothing on a chip, and no rule can hide, move or shrink one. The
filters' bar and all in it take up to 16 px of padding and 8 px of gap.
`+ Filter` and Clear filters are chips too.

```css
.quiet-filters [data-mb-chip] {
  --mb-chip-ink: var(--mb-ink);
  --mb-chip-ground: var(--mb-sunken);
  --mb-chip-icon-size: 14px;
  border-radius: var(--mb-radius-control);
}
```

A layout gives the filters the class: `settings: { filters: { class:
quiet-filters } }`.

## Names you may target

- `[data-mb-part]`: `title`, `tabs`, `filters`, `views`, `freshness`, `actions`, `questions`, `sections`
- `[data-mb-row]`: the name your layout gives it
- `[data-mb-column]`: the name your layout gives it
- `[data-block]`: `alerts`, `app`, `areas`, `bridge`, `custom`, `drivers`, `equation`, `glossary`, `kpi_tiles`, `map`, `metric_card`, `metric_list`, `metrics`, `naming`, `notice`, `pivot`, `profit_and_loss`, `prose`, `records`, `statement`, `table`, `trend`, `waterfall`
- `[data-width]`: `third`, `half`, `two_thirds`, `full`
- `[data-mb-chip]`, `[data-mb-chip-name]`, `[data-mb-chip-value]`: a filter chip, its name and its value
- a kit class of `mb help components` and its parts, such as `.mb-kpi-value`
- the state a control says it is in: `[aria-current]`, `[aria-selected]`, `[aria-expanded]`, `[aria-pressed]`
- the states `:hover`, `:focus`, `:focus-visible`, `:focus-within`, `:active`, `:disabled`, `:checked`, `:first-child`, `:last-child`, `:only-child`, `:first-of-type`, `:last-of-type`, `:empty`, `:nth-child()`, `:nth-last-child()`, `:nth-of-type()`, `:is()`, `:where()`, `:not()`, `:has()`

No other name of the core's markup is a contract, and `mb check` refuses it.

## Properties and what each takes

### Type

- `font-family`: var(--mb-font-...)
- `font-size`: var(--mb-type-...)
- `font-weight`: 400; 500; 600; normal
- `font-style`: normal; italic
- `font-variant-numeric`: normal; tabular-nums; proportional-nums; lining-nums; slashed-zero; up to 3 of them
- `line-height`: var(--mb-leading-...); normal; 1 to 3
- `letter-spacing`: normal; 0; -0.03em to 0.2em; -0.5px to 3px
- `text-transform`: none; uppercase; lowercase; capitalize
- `text-align`: start; end; center; left; right; justify
- `text-decoration`: a palette role, var(--mb-<role>); none; underline; solid; dotted; dashed; double; up to 3 of them
- `text-decoration-line`: none; underline
- `text-decoration-style`: solid; dotted; dashed; double
- `text-decoration-color`: a palette role, var(--mb-<role>); currentcolor
- `text-decoration-thickness`: auto; from-font; 1px to 2px
- `text-wrap`: wrap; nowrap; balance; pretty
- `white-space`: normal; nowrap; pre-line; pre-wrap
- `hyphens`: none; manual; auto
- `overflow-wrap`: normal; break-word; anywhere

### Colour

- `color`: a palette role, var(--mb-<role>); inherit; currentcolor
- `background-color`: a palette role, var(--mb-<role>); transparent
- `background`: a palette role, var(--mb-<role>); transparent; none
- `accent-color`, `caret-color`: a palette role, var(--mb-<role>); auto

### Spacing

- `padding`: var(--mb-space-...); var(--mb-density-pad); var(--mb-density-gap); 0; up to 4 of them
- `padding-block`, `padding-inline`, `gap`: var(--mb-space-...); var(--mb-density-pad); var(--mb-density-gap); 0; up to 2 of them
- `padding-block-start`, `padding-block-end`, `padding-inline-start`, `padding-inline-end`, `padding-top`, `padding-right`, `padding-bottom`, `padding-left`, `row-gap`, `column-gap`: var(--mb-space-...); var(--mb-density-pad); var(--mb-density-gap); 0
- `margin`: var(--mb-space-...); var(--mb-density-pad); var(--mb-density-gap); 0; auto; up to 4 of them
- `margin-block`, `margin-inline`: var(--mb-space-...); var(--mb-density-pad); var(--mb-density-gap); 0; auto; up to 2 of them
- `margin-block-start`, `margin-block-end`, `margin-inline-start`, `margin-inline-end`, `margin-top`, `margin-right`, `margin-bottom`, `margin-left`: var(--mb-space-...); var(--mb-density-pad); var(--mb-density-gap); 0; auto

### Borders and corners

- `border`, `border-top`, `border-right`, `border-bottom`, `border-left`, `border-block`, `border-inline`, `border-block-start`, `border-block-end`, `border-inline-start`, `border-inline-end`: a palette role, var(--mb-<role>); 0; none; solid; dashed; dotted; double; transparent; currentcolor; 0px to 4px; up to 3 of them
- `border-width`: 0; 0px to 4px; up to 4 of them
- `border-style`: none; solid; dashed; dotted; double; up to 4 of them
- `border-color`: a palette role, var(--mb-<role>); transparent; currentcolor; up to 4 of them
- `border-radius`: var(--mb-radius-...); 0; up to 4 of them
- `border-top-left-radius`, `border-top-right-radius`, `border-bottom-right-radius`, `border-bottom-left-radius`, `border-start-start-radius`, `border-start-end-radius`, `border-end-start-radius`, `border-end-end-radius`: var(--mb-radius-...); 0
- `outline`: var(--mb-focus-width); a palette role, var(--mb-<role>); solid; dashed; dotted; double; up to 3 of them
- `outline-width`: var(--mb-focus-width)
- `outline-offset`: var(--mb-focus-offset)
- `outline-style`: solid; dashed; dotted; double
- `outline-color`: a palette role, var(--mb-<role>)

### Depth

- `box-shadow`: var(--mb-shadow-...); none

### Background

- `background-image`: linear-gradient(to right, var(--mb-<role>), ...); none

### Sizing

- `inline-size`: auto; min-content; max-content; fit-content; 64px to 1440px; 4rem to 90rem; 10ch to 120ch; 25% to 100%
- `max-inline-size`: none; max-content; fit-content; 64px to 1440px; 4rem to 90rem; 10ch to 120ch; 25% to 100%
- `min-inline-size`: 0; auto; min-content; max-content; fit-content; 0px to 640px; 0rem to 40rem; 0ch to 60ch; 0% to 100%
- `box-sizing`: border-box; content-box

### Arranging inside a box

- `display`: block; inline; inline-block; flow-root; flex; inline-flex; grid; inline-grid; list-item; table; inline-table; table-row; table-cell
- `flex`: a growth of 1 to 12, a shrink and a basis that flex-basis takes, or 0%, such as 1 1 auto; none; auto; initial
- `flex-grow`: 1 to 12
- `flex-shrink`: 0 to 12
- `flex-basis`: auto; min-content; max-content; fit-content
- `flex-direction`: row
- `flex-wrap`: wrap; nowrap
- `flex-flow`: row; wrap; nowrap; up to 2 of them
- `grid-template-columns`: tracks such as 1fr 2fr, repeat(2, 1fr) or minmax(0, 1fr), up to 12, and fixed ones up to 960px together; none
- `grid-template-rows`: none; auto; min-content; max-content; up to 6 of them
- `grid-auto-columns`: tracks such as 1fr 2fr, repeat(2, 1fr) or minmax(0, 1fr), up to 12, and fixed ones up to 960px together
- `grid-auto-rows`: auto; min-content; max-content
- `grid-auto-flow`: row; dense; up to 2 of them
- `grid-column`, `grid-column-start`, `grid-column-end`: span N, from 1 to 12; auto
- `order`: -12 to 12
- `align-items`, `justify-items`, `place-items`: normal; stretch; start; end; center; baseline; flex-start; flex-end; self-start; self-end; first; last; safe; up to 2 of them
- `align-self`, `justify-self`, `place-self`: auto; normal; stretch; start; end; center; baseline; flex-start; flex-end; self-start; self-end; first; last; safe; up to 2 of them
- `align-content`, `justify-content`, `place-content`: normal; stretch; start; end; center; baseline; flex-start; flex-end; space-between; space-around; space-evenly; safe; up to 2 of them
- `vertical-align`: baseline; top; middle; bottom; text-top; text-bottom; sub; super

### Lists and tables

- `list-style-type`: none; disc; circle; square; decimal; lower-alpha; lower-roman
- `list-style-position`: inside; outside
- `border-collapse`: collapse; separate
- `border-spacing`: var(--mb-space-...); 0; up to 2 of them
- `table-layout`: auto; fixed
- `caption-side`: top; bottom

### Motion

- `transition`, `transition-property`: an allowed property, var(--mb-duration-...) and var(--mb-ease); none
- `transition-duration`, `transition-delay`: var(--mb-duration-...); 0s; up to 6 of them
- `transition-timing-function`: var(--mb-ease); up to 6 of them

### Cursor

- `cursor`: auto; default; pointer; help; text

### Filter chips

- `--mb-chip-ink`, `--mb-chip-ground`: a palette role, var(--mb-<role>)
- `--mb-chip-icon-size`: 12px to 24px; 0.75rem to 1.5rem

## Refused, and what to use instead

- `visibility`, `display: none`, `display: contents`, `display: table-column`, `display: table-column-group`: hides a part or a block. Use a width's stack or top in the layout, or the part's option, such as counts: hidden.
- `position: sticky`: a second sticky thing can cover the first. Set sticky: true on the layout's row or column.
- `position`, `inset*`, `top`, `right`, `bottom`, `left`, `z-index`, `float`: can lie over another part. Place it in a row's start, middle or end, or in a column of the layout's body.
- `block-size`, `max-block-size`, `min-block-size`, `height`, `max-height`, `min-height`, `aspect-ratio`: can make a box less high than its words, which are then drawn over what follows. Use padding, or the layout's body scroll: block.
- `grid-row*`, `grid-area`: can put two boxes in one place. Use order, or grid-column span N.
- `flex-direction: column`, `flex-direction: row-reverse`, `flex-direction: column-reverse`, `flex-wrap: wrap-reverse`, `flex-flow: column`, `flex-flow: row-reverse`, `flex-flow: column-reverse`, `flex-flow: wrap-reverse`: can run what does not fit off the page or over what stands before it. Use display: grid to stack, and order to change the order.
- `overflow`, `overflow-x`, `overflow-y`, `overflow-block`, `overflow-inline`, `overflow-clip-margin`, `contain`, `content-visibility`, `text-overflow`, `line-clamp`, `-webkit-line-clamp`: cuts off what does not fit. Use the layout body's scroll, or the row's scroll: sideways.
- `opacity`, `filter`, `backdrop-filter`, `mix-blend-mode`, `background-blend-mode`: fades or blends text below its measured contrast. Use a palette role for the colour, such as color var(--mb-ink-muted).
- `transform*`, `translate`, `scale`, `rotate`, `zoom`, `text-indent`, `offset*`, `perspective*`: moves a box off where the layout put it. Use the layout's rows and columns, or order.
- `clip`, `clip-path`, `mask*`, `-webkit-mask*`, `shape*`: hides part of a box. Remove it: a box shows all it holds.
- `content`, `quotes`, `counter*`: adds text the page does not hold. Use the page's hint, a section's title or the part's own option.
- `pointer-events`, `user-select`, `-webkit-user-select`, `touch-action`: stops a control from working. Remove it: every control stays usable.
- `animation*`: moves on its own. Use transition with var(--mb-duration-short) and var(--mb-ease).
