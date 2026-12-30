"""mb brand: the product's name, logo, mark, icons, typeface and locale.

Every subcommand writes files in the project and nothing else, never asks a
question, and takes --json: one document with what changed, each check with its
measurement, and every refusal with its code, field, value, rule and a suggestion
that would pass. A change is checked as a whole and written all or not at all;
with --dry-run it is checked and shown, not written.
"""

import webbrowser
from dataclasses import asdict
from pathlib import Path
from typing import Annotated, NoReturn

import typer

from metrics_book.brand import DEFAULTS, FONTS, LOOK, PREVIEW, ROLES, edit
from metrics_book.brand import material as glass
from metrics_book.brand import tokens as kit_tokens
from metrics_book.brand.accent import set_accent, set_palette
from metrics_book.brand.assets import effective
from metrics_book.brand.check import check_brand
from metrics_book.brand.document import from_document
from metrics_book.brand.look import with_defaults
from metrics_book.brand.preview import swatches, write_preview
from metrics_book.brand.reset import RESET_PARTS
from metrics_book.brand.reset import reset as reset_change
from metrics_book.brand.theme import set_theme
from metrics_book.checks.findings import render_finding
from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, refuse
from metrics_book.output.result import Result, emit, refusing, sentence, warning
from metrics_book.palettes import rules
from metrics_book.palettes.resolve import PaletteError
from metrics_book.project import ProjectError, load_project

app = typer.Typer(
    help="Set the product's name, logo, mark, icons, typeface and locale.",
    no_args_is_help=True,
)

BRAND_CODES = (*codes.BRAND, codes.PROJECT_UNUSABLE)
DarkOption = Annotated[
    Path | None, typer.Option("--dark", help="The variant for dark mode.")
]


def _root() -> Path:
    try:
        return load_project().root
    except ProjectError as error:
        raise project_unusable(error) from error


def _apply(
    command: str,
    changes: list[edit.Change] | list[Refusal],
    *,
    dry_run: bool,
    json_output: bool,
) -> NoReturn:
    result = edit.run(_root(), command, changes, dry_run=dry_run)
    verb = "would change" if dry_run else "changed"
    lines = [f"{verb} {path}" for path in result.changed] or ["nothing to change"]
    if dry_run:
        lines.append(str(result.details["diff"]))
    warned = result.details.get("warnings")
    if isinstance(warned, list):
        lines += [f"warning: {render_finding(each)}" for each in warned]
    emit(f"brand {command}", result, json_output=json_output, text="\n".join(lines))


@app.command("show")
@refusing("brand show", BRAND_CODES)
def show(json_output: JsonOption = False) -> None:
    """The brand as resolved, with where each value comes from. With --json,
    `tokens` holds every --mb- token a report may use, with its value in each mode
    this project offers (mb help kit). A face from the project's own font files is
    named here as the app draws it; a report draws it in the `font` pin.

    Example: mb brand show --json
    """
    root = _root()
    brand = edit.load(root)
    shown = effective(brand.files)
    look = with_defaults(brand.settings)
    settings = {
        key: {
            "value": brand.settings.get(key, default),
            "source": "project" if key in brand.settings else "default",
        }
        for key, default in DEFAULTS.items()
    } | {
        key: {
            "value": dict(look)[key],
            "source": "project" if key in brand.settings else "default",
        }
        for key in LOOK
    }
    files = {
        role: [
            {"file": name, "source": "project" if name in brand.files else "default"}
            for name in sorted(shown)
            if name.rsplit(".", 1)[0] == role
        ]
        for role in ROLES
    }
    own = f"{brand.palette}.yml" in brand.palette_files
    palette = {"name": brand.palette, "source": "project" if own else "core"}
    try:
        sidebar = edit.rail(brand)
        told = (*sidebar.refusals(), *sidebar.warnings())
    except PaletteError as error:
        # A dark part of a light-only project whose palette has no dark roles: mb check
        # and mb build refuse it, and this still explains the rest.
        sidebar = edit.rail(brand, brand.colours)
        told = (error.refusal,)
    source = "project" if sidebar.own else "default"
    why = [sentence(refusal) for refusal in told]
    text = "\n".join(
        [
            *(
                f"{key}: {entry['value']} ({entry['source']})"
                for key, entry in settings.items()
            ),
            f"sidebar: {sidebar.asked} ({source}), drawn {sidebar.style}",
            *why,
        ]
    )
    emit(
        "brand show",
        Result(
            details={
                "settings": settings,
                "files": files,
                "palette": palette,
                # What components.rail.style resolves to: brand.json holds `drawn`.
                # `colours` are the roles made from the brand, by mode, and `ground`
                # what light mode's sheet lies on beside them.
                "rail": {
                    "value": sidebar.asked,
                    "source": source,
                    "drawn": sidebar.style,
                    "why": why,
                    "colours": sidebar.derived,
                    "ground": sidebar.tint,
                },
                "tokens": kit_tokens.everything(brand.settings, brand.colours),
                # The glass ground's opacity in each mode (K10): look.css draws it
                # under `material: glass`, and no report carries it.
                "material": {
                    mode: asdict(found)
                    for mode, found in glass.opacities(brand.colours).items()
                },
            }
        ),
        json_output=json_output,
        text=text,
    )


@app.command("check")
@refusing("brand check", BRAND_CODES)
def check(json_output: JsonOption = False) -> None:
    """Run only the brand and palette checks, each with the number it measured.

    Example: mb brand check --json
    """
    brand = edit.load(_root())
    # Every mode the screen draws: a dark rail's dark under light only too.
    colours = edit.drawn(brand)
    checks = check_brand(brand.settings, brand.files, colours)
    warned = [
        finding.to_json()
        for finding in [
            *rules.warnings(colours),
            *rules.rail_warnings(colours, brand.settings),
            # Glass in the offered modes only: a dark rail draws no glass.
            *glass.warnings(brand.settings, brand.colours),
        ]
    ]
    sidebar = edit.rail(brand)
    warned += [warning(refusal) for refusal in sidebar.warnings()]
    result = Result(
        checks=tuple(checks),
        refusals=(
            *(c.refusal() for c in checks if not c.passed),
            *(finding.refusal for finding in rules.check(colours)),
            *sidebar.refusals(),
        ),
        details={"warnings": warned},
    )
    text = [f"{len(checks)} checks", *(f"warning: {render_finding(w)}" for w in warned)]
    emit("brand check", result, json_output=json_output, text="\n".join(text))


@app.command("apply")
@refusing("brand apply", BRAND_CODES)
def apply(
    document: Annotated[
        Path,
        typer.Argument(
            help="A YAML file: the brand keys, and a path for each logo and mark file."
        ),
    ],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Set the whole brand from one document, all of it or none of it.

    Keys left out keep their value. Paths are relative to the document. The keys
    are the `brand:` keys of stack.yml (the look too: modes, default_mode, fonts,
    radius, shadow, density and components, each merged key by key), logo,
    logo_dark, mark, mark_dark and social for the files, and palette, accent and
    accent_dark for the colours. null returns a key to its default. In the
    document, `components.sign_in.image` and `.video` are paths relative to the
    document, copied to `brand/sign-in.*`; in stack.yml they are `brand/` paths.

    Example: mb brand apply brand.yml --dry-run --json
    """
    _apply("apply", from_document(document), dry_run=dry_run, json_output=json_output)


@app.command("name")
@refusing("brand name", BRAND_CODES)
def name(
    value: Annotated[str, typer.Argument(help="The product name, 1 to 40 characters.")],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Set the product name.

    Example: mb brand name "Acme Metrics" --json
    """
    _apply(
        "name",
        [edit.set_settings(name=value)],
        dry_run=dry_run,
        json_output=json_output,
    )


def _image_command(
    role: str, file: Path, dark: Path | None, dry_run: bool, json_output: bool
) -> NoReturn:
    changes = [edit.set_file(role, file, "file")]
    if dark is not None:
        changes.append(edit.set_file(f"{role}-dark", dark, "--dark"))
    _apply(role, changes, dry_run=dry_run, json_output=json_output)


@app.command("logo")
@refusing("brand logo", BRAND_CODES)
def logo(
    file: Annotated[Path, typer.Argument(help="The full logo, landscape: SVG or PNG.")],
    dark: DarkOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Check and copy the full logo into brand/.

    Example: mb brand logo assets/logo.svg --dark assets/logo-dark.svg --dry-run --json
    """
    _image_command("logo", file, dark, dry_run, json_output)


@app.command("mark")
@refusing("brand mark", BRAND_CODES)
def mark(
    file: Annotated[Path, typer.Argument(help="The square mark: SVG or PNG.")],
    dark: DarkOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Check and copy the square mark into brand/. Every icon is made from it.

    Example: mb brand mark assets/mark.svg --json
    """
    _image_command("mark", file, dark, dry_run, json_output)


@app.command("accent")
@refusing("brand accent", BRAND_CODES)
def accent(
    colour: Annotated[str, typer.Argument(help="The accent for light mode: #rrggbb.")],
    dark: Annotated[
        str | None,
        typer.Option(help="The accent for dark mode; derived when left out."),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Set the accent: writes palettes/<project>.yml and names it in stack.yml.

    Without --dark, the dark accent is the colour stepped lighter in OKLCH until
    it passes the dark checks; the result shows it and its contrast.

    Example: mb brand accent "#0b6e4f" --json
    """
    _apply(
        "accent",
        [set_accent(colour, dark)],
        dry_run=dry_run,
        json_output=json_output,
    )


@app.command("theme")
@refusing("brand theme", BRAND_CODES)
def theme(
    primary: Annotated[str, typer.Argument(help="The brand's main colour: #rrggbb.")],
    neutral: Annotated[
        str | None,
        typer.Option(
            help=(
                "A second brand colour whose hue tints the greys, such as a navy. "
                "Its chroma is capped, so grounds stay grey. Default: the primary."
            )
        ),
    ] = None,
    dark: Annotated[
        str | None,
        typer.Option(help="The accent for dark mode; derived when left out."),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Make the whole light and dark theme from one or two brand colours.

    Material 3's tonal palettes, placed in OKLCH: every role is a fixed tone
    (CIELAB L*) of the brand's hue or of a near-grey, so contrast holds in both
    modes. The primary is the light accent when white text reads on it at 4.5:1,
    else its tone 40; it is the dark accent when the dark page reads on it at
    4.5:1, else its tone 80. --dark sets the dark accent outright. Writes
    palettes/<project>.yml and names it in stack.yml; the result has each
    accent's tone and every text pair's contrast.
    Read mb help brand first; then mb brand preview --png to see both modes.

    Example: mb brand theme "#0b6e4f" --neutral "#1b2a3a" --dry-run --json
    """
    _apply(
        "theme",
        [set_theme(primary, neutral, dark)],
        dry_run=dry_run,
        json_output=json_output,
    )


@app.command("palette")
@refusing("brand palette", BRAND_CODES)
def palette(
    name: Annotated[str, typer.Argument(help="A core palette or one in palettes/.")],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Name the palette the product uses.

    Example: mb brand palette harbor --json
    """
    _apply("palette", [set_palette(name)], dry_run=dry_run, json_output=json_output)


@app.command("font")
@refusing("brand font", BRAND_CODES)
def font(
    value: Annotated[
        str | None, typer.Argument(help="One of the pinned typefaces.")
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Set the typeface; without a name, list the choices.

    Example: mb brand font ibm-plex-sans --json
    """
    if value is None:
        emit(
            "brand font",
            Result(details={"fonts": list(FONTS), "default": DEFAULTS["font"]}),
            json_output=json_output,
            text="\n".join(FONTS),
        )
    _apply(
        "font",
        [edit.set_settings(font=value)],
        dry_run=dry_run,
        json_output=json_output,
    )


@app.command("locale")
@refusing("brand locale", BRAND_CODES)
def locale(
    value: Annotated[str, typer.Argument(help="A BCP 47 tag, like da-DK.")],
    currency: Annotated[
        str | None,
        typer.Option(
            help=(
                "The default for money without a defined currency, like DKK. "
                "No conversion."
            )
        ),
    ] = None,
    week_starts: Annotated[
        str | None, typer.Option(help="The first day of the week.")
    ] = None,
    time_zone: Annotated[
        str | None,
        typer.Option(
            help="The IANA time zone the project's days end in, like Europe/Copenhagen."
        ),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Set how numbers read.

    Definitions keep their currency. The brand currency applies only where no
    currency is defined. Nothing converts amounts. The time zone sets when the
    project's days end: a change compares the complete ones.

    Example: mb brand locale da-DK --currency DKK --json
    """
    given = {
        "locale": value,
        "currency": currency,
        "week_starts": week_starts,
        "time_zone": time_zone,
    }
    changes = [edit.set_settings(**{k: v for k, v in given.items() if v is not None})]
    _apply("locale", changes, dry_run=dry_run, json_output=json_output)


@app.command("reset")
@refusing("brand reset", BRAND_CODES)
def reset(
    part: Annotated[
        str | None,
        typer.Argument(
            help=f"One of {', '.join(RESET_PARTS)}; none resets the whole brand."
        ),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Return a part of the brand, or all of it, to the default.

    Example: mb brand reset accent --dry-run --json
    """
    if part is not None and part not in RESET_PARTS:
        raise refuse(
            codes.BRAND_RESET_PART,
            f"one of {', '.join(RESET_PARTS)}",
            field="part",
            value=part,
        )
    _apply("reset", [reset_change(part)], dry_run=dry_run, json_output=json_output)


@app.command("preview")
@refusing("brand preview", BRAND_CODES)
def preview(
    png: Annotated[
        Path | None,
        typer.Option(
            "--png",
            help="Write light and dark screenshots here instead of opening the page.",
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Write a page of every icon at its sizes, the logo and mark in each mode,
    the social image and a swatch sheet of every colour role in its group, and
    open it. A ratio carries a pass or fail mark only where a palette rule
    holds it: text at 4.5:1 on the grounds it sits on, the comparison marks at
    3:1 on surface, and input at 3:1 on surface, a warning marked warn. Every
    other pair, such as a category, a sequential step or the accent, is its
    ratio alone. With --png, write screenshots an agent can read. --json lists
    each role's group, colour and measured pairs under `swatches`; a pair a rule
    holds adds `minimum` and `passed`, and `warning` when the rule only warns.

    Components, such as buttons, tables and the sign-in page, are not drawn
    here: run mb kit preview --specimen --json on the dev stack to see them in
    this look.

    Example: mb brand preview --png .metrics_book/state/brand --json
    """
    root = _root()
    brand = edit.load(root)
    written = write_preview(root, brand.settings, brand.files, brand.colours, png)
    if png is None and not json_output:
        webbrowser.open((root / PREVIEW).as_uri())
    paths = tuple(
        str(path.relative_to(root) if path.is_relative_to(root) else path)
        for path in written
    )
    emit(
        "brand preview",
        Result(changed=paths, details={"swatches": swatches(brand.colours)}),
        json_output=json_output,
        text="\n".join(f"wrote {path}" for path in paths),
    )
