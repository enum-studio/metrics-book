"""Which palette a project uses: its stack.yml's name, found in the project's palettes/
folder first and then the core's, with `extends` and per-mode overrides applied."""

from collections.abc import Mapping
from difflib import get_close_matches
from pathlib import Path

import yaml
from jsonschema.exceptions import best_match

from metrics_book.assets import ASSETS
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.palettes import (
    GRADIENT_ROLES,
    MODES,
    ROLES,
    SELECTED_ROLES,
    SIDEBAR,
    SIDEBAR_ROLES,
    Palette,
    sidebar,
)
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.status import TRIO_ROLES, tones, trio
from metrics_book.palettes.suggest import nearest_passing
from metrics_book.project import (
    DEFAULT_PALETTE,
    STACK_FILE,
    ProjectError,
    describe,
    parse_stack,
    schema_errors,
)

PALETTES_FOLDER = "palettes"
CORE = ASSETS / PALETTES_FOLDER


class PaletteError(ProjectError, RefusalError):
    """A palette that cannot be resolved: the sentence, the file it is about, and a
    Refusal an agent can act on."""

    def __init__(self, message: str, file: str, refusal: Refusal) -> None:
        RefusalError.__init__(self, [refusal], message)
        self.file = file
        self.refusal = refusal


def palette_file(name: str, root: Path | None) -> Path:
    """The file a palette name stands for: the project's, else the core's."""
    if root is not None and (own := root / PALETTES_FOLDER / f"{name}.yml").is_file():
        return own
    return CORE / f"{name}.yml"


def resolve_project(root: Path) -> tuple[str, Palette]:
    """The name and resolved colours of the palette the project at root uses; a
    template has no stack.yml and uses Bottle."""
    stack = root / STACK_FILE
    name = DEFAULT_PALETTE
    modes: tuple[str, ...] = MODES
    if stack.is_file():
        parsed = parse_stack(
            stack.read_text(),
            allow_missing_search=(stack.parent / "access/anonymous.yml").exists(),
        )
        name = parsed.palette
        # A project that offers one mode needs, and is checked in, that mode only.
        asked = parsed.brand.get("modes")
        if isinstance(asked, list) and (
            offered := tuple(m for m in MODES if m in asked)
        ):
            modes = offered
    return name, resolve(name, root, modes=modes)


def with_modes(
    palette: Palette, name: str, root: Path | None, modes: tuple[str, ...]
) -> Palette:
    """palette with every mode of modes, in light then dark order: a mode it lacks,
    such as the dark a dark rail draws under light only, is resolved from name as
    any mode is, so a palette with no colours for it is refused as when both modes
    are offered."""
    missing = tuple(mode for mode in MODES if mode in modes and mode not in palette)
    if not missing:
        return palette
    found = resolve(name, root, modes=missing)
    whole = {
        mode: palette[mode] if mode in palette else found[mode]
        for mode in MODES
        if mode in palette or mode in found
    }
    _whole_sidebar(name, whole)
    return whole


def resolve(
    name: str,
    root: Path | None = None,
    *,
    asked_by: str = STACK_FILE,
    modes: tuple[str, ...] = MODES,
) -> Palette:
    """The palette name stands for, every role set in both modes.

    root is the project folder, or None for the core's palettes only. asked_by is
    the file that names the palette, for the message when it cannot be found.
    Raises PaletteError (a ProjectError) naming the file and the name for an
    unknown palette, a cycle of `extends`, a bad colour or a missing role. With
    modes, only those modes are resolved and need every role.
    """
    resolved = _resolve(name, root, asked_by, (), modes)
    _whole_sidebar(name, resolved)
    # Defaults only once the chain is merged, so a palette that changes its
    # accent also changes a gradient it does not name, and one that changes its
    # surface gets the status colours derived on that surface.
    return {mode: _with_defaults(mode, colours) for mode, colours in resolved.items()}


def _with_defaults(mode: str, colours: Mapping[str, str]) -> dict[str, str]:
    """colours with the gradient first and the status roles it lacks last, so the
    roles keep the spec's order."""
    filled = {role: colours["accent"] for role in GRADIENT_ROLES} | dict(colours)
    derived = trio(mode, colours["surface"])
    whole = filled | {
        role: derived[role]
        for role in ROLES
        if role in TRIO_ROLES and role not in filled
    }
    return whole | tones(mode, whole["better"], whole["worse"])


def _resolve(
    name: str,
    root: Path | None,
    asked_by: str,
    chain: tuple[str, ...],
    modes: tuple[str, ...],
) -> Palette:
    path = palette_file(name, root)
    shown = f"{PALETTES_FOLDER}/{name}.yml"
    field = "palette" if asked_by == STACK_FILE else "extends"
    if name in chain:
        raise PaletteError(
            f"{asked_by}: extends {name}, which extends back to it "
            f"({' -> '.join((*chain, name))})",
            asked_by,
            Refusal(
                codes.PALETTE_CYCLE, field, name, "no palette extends itself", None
            ),
        )
    if not path.is_file():
        core = sorted(f.stem for f in CORE.glob("*.yml"))
        known = sorted({*core, *_stems(root / PALETTES_FOLDER if root else None)})
        close = get_close_matches(name, known, n=1)
        raise PaletteError(
            f"{asked_by}: no palette named {name}; a project's is {shown}, "
            f"and the core has {', '.join(core)}",
            asked_by,
            Refusal(
                codes.PALETTE_UNKNOWN,
                field,
                name,
                f"one of {', '.join(known)}",
                close[0] if close else None,
            ),
        )
    try:
        document = yaml.safe_load(path.read_text())
    except yaml.YAMLError as error:
        raise PaletteError(
            f"{shown}: {error}",
            shown,
            Refusal(codes.PALETTE_INVALID, "", None, "a YAML file", None),
        ) from error
    if (problem := best_match(schema_errors(document, "palette"))) is not None:
        instance = problem.instance
        raise PaletteError(
            describe(problem, shown),
            shown,
            Refusal(
                codes.PALETTE_INVALID,
                ".".join(str(part) for part in problem.absolute_path),
                instance if isinstance(instance, str | int | float) else None,
                str(problem.schema.get("patternErrorMessage", problem.message)),
                None,
            ),
        )
    base = document.get("extends")
    merged = (
        {
            mode: dict(colours)
            for mode, colours in _resolve(
                base, root, shown, (*chain, name), modes
            ).items()
        }
        if base
        else {mode: {} for mode in modes}
    )
    for mode in modes:
        for role, value in document.get(mode, {}).items():
            if isinstance(value, dict):
                merged[mode].update(
                    (f"{role}-{part}", colour.lower()) for part, colour in value.items()
                )
            elif isinstance(value, list):
                merged[mode].update(
                    (f"{role}-{n}", colour.lower()) for n, colour in enumerate(value, 1)
                )
            else:
                merged[mode][role] = value.lower()
        for role in ROLES:
            if role not in merged[mode] and role not in TRIO_ROLES:
                raise PaletteError(
                    f"{shown}: {mode} has no {role}",
                    shown,
                    Refusal(
                        codes.PALETTE_ROLE_MISSING,
                        f"{mode}.{role}",
                        None,
                        "every role set in both modes, or inherited with extends",
                        _suggestion(role, merged[mode]),
                    ),
                )
    return merged


def _whole_sidebar(name: str, palette: Palette) -> None:
    """Refuses a sidebar that is not whole: every role in every mode resolved, once
    one is set, and the current item's ground with its text. A role left out would
    be borrowed from a mode, which is what the sidebar's own colours are there to
    end."""
    own = {mode: sidebar(colours) for mode, colours in palette.items()}
    if not any(own.values()):
        return
    shown = f"{PALETTES_FOLDER}/{name}.yml"
    for mode, found in own.items():
        needed: tuple[str, ...] = SIDEBAR_ROLES
        if any(role in found for role in SELECTED_ROLES):
            needed = (*SIDEBAR_ROLES, *SELECTED_ROLES)
        for role in needed:
            if role not in found:
                raise PaletteError(
                    f"{shown}: {mode} has no {SIDEBAR}.{role}",
                    shown,
                    Refusal(
                        codes.PALETTE_ROLE_MISSING,
                        f"{mode}.{SIDEBAR}.{role}",
                        None,
                        "a sidebar names every role, in both modes",
                        palette[mode].get(role),
                    ),
                )


def _stems(folder: Path | None) -> set[str]:
    if folder is None or not folder.is_dir():
        return set()
    return {file.stem for file in folder.glob("*.yml")}


def _suggestion(role: str, colours: dict[str, str]) -> str:
    """What to write for a missing role: for a role the palette gained later, a
    colour that passes its rule, found from the roles the palette already has;
    otherwise to extend the default palette."""
    extend = f"extends: {DEFAULT_PALETTE}"
    accent_soft = colours.get("accent-soft", "")[:7]
    found: str | None = None
    if role == "nav-highlight" and accent_soft and "ink" in colours:
        found = nearest_passing(accent_soft, 4.5, colours["ink"][:7])
    elif role == "badge" and "accent" in colours:
        found = colours["accent"]
    elif role == "badge-ink" and "accent-ink" in colours and "badge" in colours:
        ink, badge = colours["accent-ink"], colours["badge"][:7]
        found = ink if contrast(ink, badge) >= 4.5 else nearest_passing(ink, 4.5, badge)
    return found or extend
