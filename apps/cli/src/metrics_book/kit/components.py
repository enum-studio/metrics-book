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
# Design kit components: the twelve parts every report is built from

Build what people see from these classes before writing CSS of your own. The
kit block `mb fmt` writes into each report holds them; they draw in the
project's tokens (`mb help kit`), so a brand change restyles them. A variant
the project picks in its look is a data attribute named as the setting: take
its value from `mb kit components --json` (`chosen`). A variant a token
carries needs nothing in the markup.

```bash
mb kit components --json   # every component, its variants and the project's choice
mb fmt                     # writes the palette, font, look and kit blocks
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
    on = f" on `{variant['on']}`" if "on" in variant else ""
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
    parts.append("## States\n\n" + str(manifest()["states"]).strip() + "\n")
    return "\n".join(parts)


def _setting(look: Mapping[str, Any], path: str) -> object:
    value: object = look
    for key in path.split("."):
        value = value.get(key) if isinstance(value, Mapping) else None
    return value


def _chosen(variant: Mapping[str, Any], look: Mapping[str, Any], values: Any) -> Any:
    if "token" in variant:
        return values[variant["token"].removeprefix("--mb-")]
    if "attribute" in variant:
        chosen = _setting(look, variant["setting"])
        return str(chosen).lower() if isinstance(chosen, bool) else chosen
    return None


def for_project(settings: Settings) -> list[dict[str, Any]]:
    """Every component with its variants and, for each, the project's choice: an
    attribute's value from the look, a token's resolved value in light mode."""
    look = with_defaults(settings)
    values = tokens(settings, report=True)["light"]
    result = []
    for each in components():
        markup = each["markup"]
        variants = []
        for variant in each["variants"]:
            chosen = _chosen(variant, look, values)
            if "attribute" in variant and chosen is not None:
                for value in variant["values"]:
                    default = f'{variant["attribute"]}="{str(value).lower()}"'
                    markup = markup.replace(
                        default, f'{variant["attribute"]}="{chosen}"'
                    )
            variants.append({**variant, "chosen": chosen})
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
