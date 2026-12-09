"""The kit's components as agents read them, from packages/kit/components.yml: the
`mb help components` topic, which apps/cli/scripts/sync_components_topic.py writes,
and each component with the project's chosen variants for `mb kit components`."""

from collections.abc import Mapping
from typing import Any

from metrics_book.brand import Settings
from metrics_book.brand.look import with_defaults
from metrics_book.brand.tokens import tokens
from metrics_book.kit.block import manifest

TOPIC_HEAD = """\
# Design kit components: the thirteen parts every report is built from

Build what people see from these classes before writing CSS of your own. The
kit block `mb fmt` writes into each report holds them; they draw in the
project's tokens (`mb help kit`), so a brand change restyles them.

The variant rule, as Material 3 and Apple's kits split it:

- A class says what this instance is: `mb-button`, `primary`, `destructive`.
- A `data-` attribute named as the look setting says how the project draws
  it: `data-layout`, `data-style`, `data-inset`, `data-numbered`. Take its
  value from `mb kit components --json` (`chosen`); `mb kit check` warns
  `kit.variant.stale` where a report's differs from the look.
- Native and ARIA attributes carry state: `disabled`, `aria-pressed`,
  `aria-current`, `aria-busy`.
- One other kind: a `data-` attribute that carries the data's own meaning,
  which the report writes per row: `data-outcome` (`better` or `worse`) on a
  change, `data-status` (`better`, `warning` or `worse`) on a status,
  `data-label` (the column's name) on a table cell.

A look setting a token carries, such as the card's corner, needs nothing in
the markup.

```bash
mb kit components --json   # every component, its variants and the project's choice
mb fmt                     # writes the palette, font, look and kit blocks
mb kit check --json        # a variant attribute the look no longer sets, and more
mb check                   # a missing or stale kit block is a warning
```
"""


def components() -> list[dict[str, Any]]:
    found = manifest()["components"]
    if not isinstance(found, list):
        raise ValueError("components.yml has no list of components")
    return found


def _variant(variant: Mapping[str, Any]) -> str:
    if "token" in variant:
        return f"`{variant['setting']}`, by `{variant['token']}`"
    values = " or ".join(f"`{value}`".lower() for value in variant["values"])
    if "class" in variant:
        return f"the class {values}"
    on = f" on `{variant['container']}`" if "container" in variant else ""
    return f"`{variant['attribute']}`{on}: {values} (`{variant['setting']}`)"


def topic() -> str:
    """The text of help_topics/components.md."""
    parts = [TOPIC_HEAD]
    for each in components():
        variants = each["variants"]
        lines = [
            f"## {each['title']}: `{each['class']}`",
            "",
            f"For {each['use_for']}.",
            "",
            f"- Do: {each['do']}.",
            f"- Don't: {each['dont']}.",
        ]
        if variants:
            listed = "; ".join(_variant(variant) for variant in variants)
            lines.append(f"- Variants: {listed}.")
        lines += ["", "```html", each["markup"].rstrip("\n"), "```", ""]
        parts.append("\n".join(lines))
    styles = str(manifest()["text_styles"]).strip()
    parts.append("## Text styles: `mb-type-*`\n\n" + styles + "\n")
    parts.append("## States\n\n" + str(manifest()["states"]).strip() + "\n")
    return "\n".join(parts)


def _setting(look: Mapping[str, Any], path: str) -> object:
    value: object = look
    for key in path.split("."):
        value = value.get(key) if isinstance(value, Mapping) else None
    return value


def declared(variant: Mapping[str, Any]) -> list[str]:
    """An attribute variant's values as markup writes them."""
    return [str(value).lower() for value in variant["values"]]


def _written(variant: Mapping[str, Any], value: object) -> str | None:
    """The look's value of an attribute variant as markup writes it, or None when it
    is not one of the values components.yml declares: a hand-edited stack.yml never
    puts its own text into the markup an agent copies."""
    written = str(value).lower() if isinstance(value, bool | str) else None
    return written if written in declared(variant) else None


def attribute_choice(
    variant: Mapping[str, Any], settings: Settings
) -> tuple[str, bool]:
    """The value an attribute variant takes for the project, and whether it is the
    default because the look's own value is not one components.yml declares."""
    chosen = _written(variant, _setting(with_defaults(settings), variant["setting"]))
    if chosen is not None:
        return chosen, False
    default = _written(variant, _setting(with_defaults({}), variant["setting"]))
    return (default if default is not None else declared(variant)[0]), True


def for_project(settings: Settings) -> list[dict[str, Any]]:
    """Every component with its variants and, for each, the project's choice: an
    attribute's value from the look, always one components.yml declares (the
    default, with `chosen_is_default`, when the look's is not), and a token's
    resolved value in light mode."""
    values = tokens(settings)["light"]
    result = []
    for each in components():
        markup = each["markup"]
        variants = []
        for variant in each["variants"]:
            if "token" in variant:
                token = variant["token"].removeprefix("--mb-")
                variants.append({**variant, "chosen": values[token]})
                continue
            if "attribute" not in variant:
                variants.append({**variant, "chosen": None})
                continue
            chosen, is_default = attribute_choice(variant, settings)
            entry: dict[str, Any] = {**variant, "chosen": chosen}
            if is_default:
                entry["chosen_is_default"] = True
                entry["note"] = (
                    "the look's value is not one of values, so this is the "
                    "default; mb brand check names the fix"
                )
            for value in declared(variant):
                markup = markup.replace(
                    f'{variant["attribute"]}="{value}"',
                    f'{variant["attribute"]}="{chosen}"',
                )
            variants.append(entry)
        result.append(
            {
                "name": each["name"],
                "class": each["class"],
                "use_for": each["use_for"],
                "do": each["do"],
                "dont": each["dont"],
                "variants": variants,
                "markup": markup,
            }
        )
    return result
