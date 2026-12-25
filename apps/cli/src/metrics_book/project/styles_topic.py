"""The text of `mb help styles`, from the list the check reads, which
apps/cli/scripts/sync_styles_topic.py writes."""

from metrics_book.project.styles import (
    BAR,
    BOXES,
    FILE,
    MOST_DECLARATIONS,
    MOST_SELECTORS,
    READABLE,
    hooks,
    table,
    takes,
)

HEAD = f"""\
# Give pages a look of your own: {FILE}

`{FILE}`, at the project's root beside `shell.yml`, holds classes of your own in
plain CSS. A page, a section, a block, or a layout's row, column or part takes
one with `class: <name>`, or a list of up to three. Colours, fonts and corners
for every page stay in the brand (`mb help brand`).

```yaml
# pages/finance/month_end.yml
sections:
  - title: Where we landed
    class: summary-panel
    blocks:
      - kpi_tiles: {{ metrics: [net_revenue], class: headline }}
```

```css
/* {FILE} */
.summary-panel {{
  padding: var(--mb-space-4);
  border-radius: var(--mb-radius-card);
  background: var(--mb-sunken);
}}
.headline .mb-kpi-value {{
  font-size: var(--mb-type-display);
}}
```

styles.css says how a part looks. The layout says where it stands and how wide it is.
Whoever wants another shape draws the part. A width is `width:` on a block or a
column's `span` in the layout (`mb help layouts`), a place is a layout's row or
column, and a drawing is `draw: <name>` on a block, with your script
in `blocks/<name>.js`.

```bash
mb check --json    # refuses what is below with line, value, rule and suggestion
mb styles --json   # each class, where it is used, and what it changes of the kit
mb dev up --json   # look at 375, 768, 1280 and 1920, light and dark
```

A class of the kit needs no rule: `{BOXES[0]}` is a block's surface, border and
corners, and `{BOXES[1]}` the one grey. A layout's row may also be `{BAR}`, the
slim bar. No other kit class can be given with `class:`.

## Rules

- A selector starts with a class of your own: a lower case letter and up to 31
  letters, digits, `_` or `-`, not starting with `mb-`. After it may come kit
  classes, the hooks below, elements, states, and the space, `>`, `+` and `~`
  between them. No id, no `::before`, no other attribute.
- A size, a space, a corner, a shadow, a font and a time are tokens
  (`mb help kit`), and a colour is a palette role on a property that takes it.
- Text stands at {READABLE}:1 on its ground, light and dark, in the project's
  palette. A ground must carry the core's own inks too, unless the rule names one
  run of text and sets its colour. A colour with no ground in its own rule is
  measured on the page's, and a state or a width with what the element has at rest.
  A rule for a button, a change, a status, or whatever `*` finds, that sets a ground
  or an ink sets both.
- No size, no `display`, no alignment, no order and no `margin: auto`. A box is as
  wide as its place and as high as what it holds.
- A table and the boxes round it in its block take up to 8 px of padding and margin,
  a cell up to 16, what a cell holds up to 4, type up to the heading's size and
  corners up to a card's. More is cut to that, so no word in it is cut or covered.
- `@media` is {", ".join(f"`{each}`" for each in table()["media"])}. No other
  at-rule.
- No `!important`, `calc()`, `min()`, `max()`, `clamp()`, `url()`, fallback in
  `var()`, custom property of your own, rule inside a rule, or backslash. A
  character outside plain ASCII stands only in a comment.
- At most `styles.max_bytes` of `conventions.yml`, 64 KiB unless you raise it, and
  {MOST_SELECTORS} selectors and {MOST_DECLARATIONS} declarations a rule.

The core serves the file as it read it, comments left out, to pages and their
exports alone. It never reaches the menu, the sign-in page or what is sealed: a
masked or withheld value, a failure, the freshness, an export's filter line, a
figure's `where` words, dialogs, and the buttons that step through a presentation.

## Filter chips

A chip takes a border, corners, padding, a font and an icon size. Its ink and
ground are two properties, and a rule that sets one sets both. `color` and
`background` do nothing on a chip, and no rule can hide, move or shrink one. The
filters, the actions and the saved views take up to 16 px of padding, 8 px of gap
and the heading's size of type.
`+ Filter` and Clear filters are chips too.

```css
.quiet-filters [data-mb-chip] {{
  --mb-chip-ink: var(--mb-ink);
  --mb-chip-ground: var(--mb-sunken);
  --mb-chip-icon-size: 14px;
  border-radius: var(--mb-radius-control);
}}
```

A layout gives the filters the class: `settings: {{ filters: {{ class:
quiet-filters }} }}`.
"""


def topic() -> str:
    """The text of help_topics/styles.md."""
    listed = table()
    lines = [HEAD, "## Names you may target", ""]
    for name, values in hooks().items():
        said = ", ".join(f"`{value}`" for value in values)
        lines.append(f"- `[{name}]`: {said or 'the name your layout gives it'}")
    flags = ", ".join(f"`[{name}]`" for name in listed["flags"])
    lines += [
        f"- {flags}: a filter chip, its name and its value",
        "- a kit class of `mb help components` and its parts, such as `.mb-kpi-value`",
        "- the state a control says it is in: "
        + ", ".join(f"`[{name}]`" for name in listed["aria"]),
        "- the states "
        + ", ".join(
            [
                *(f"`:{name}`" for name in listed["states"]),
                *(f"`:{name}()`" for name in (*listed["counted"], *listed["nesting"])),
            ]
        ),
        "",
        "No other name of the core's markup is a contract, and `mb check` refuses it.",
        "",
        "## Properties and what each takes",
    ]
    for area in listed["allowed"]:
        lines += ["", f"### {area['area']}", ""]
        said_by: dict[str, list[str]] = {}
        for name in area["properties"]:
            said_by.setdefault(takes(name), []).append(f"`{name}`")
        lines += [f"- {', '.join(names)}: {what}" for what, names in said_by.items()]
    lines += ["", "## Refused, and what to use instead", ""]
    for refused in listed["refused"]:
        names = [f"`{name}`" for name in refused["names"]]
        names += [
            f"`{name}: {value}`"
            for name, values in refused.get("values", {}).items()
            for value in values
        ]
        lines.append(f"- {', '.join(names)}: {refused['why']}. {refused['use']}.")
    return "\n".join([*lines, ""])
