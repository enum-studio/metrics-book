"""The kit block: the core's kit.css, written by mb fmt into each report after the
look block (design kit, K2). Missing, stale or doubled is a warning, never a
refusal, and only an exact kit block hides its lines from the scan and the lock."""

import json
from pathlib import Path

import pytest
from test_palette_reports import LOOK, REPORT, acme

from metrics_book.kit import block as kit
from metrics_book.palettes.__main__ import main
from metrics_book.palettes.render import strip_block
from metrics_book.palettes.reports import problems, stamp
from metrics_book.palettes.resolve import resolve

__all__ = ["acme"]
ROOT = Path(__file__).resolve().parents[4]
HARBOR = resolve("harbor")


def kit_issues(text: str) -> list[tuple[str, str, bool]]:
    return [
        (f.refusal.code, f.what, f.warning)
        for f in problems(text, "harbor", HARBOR, LOOK, kit=True)
    ]


def stamped() -> str:
    return stamp(REPORT, "harbor", HARBOR, LOOK, kit=True) or ""


def test_the_kit_block_is_kit_css_after_the_look_block() -> None:
    lines = stamped().splitlines()
    look_end = lines.index("      /* look end */")
    assert lines[look_end + 1] == (
        f"      /* kit {kit.version()}: written by mb fmt from the core's kit; "
        "change the brand, not this block */"
    )
    first, last = kit.spans(lines)[0]
    body = "\n".join(line.removeprefix("      ") for line in lines[first + 1 : last])
    assert body == (ROOT / "packages/kit/kit.css").read_text().rstrip("\n")
    package = json.loads((ROOT / "packages/kit/package.json").read_text())
    assert kit.version() == package["version"]


def test_stamping_is_stable_and_the_lock_strips_the_block() -> None:
    text = stamped()
    assert kit_issues(text) == []
    assert stamp(text, "harbor", HARBOR, LOOK, kit=True) == text
    assert strip_block(text) == REPORT


def test_without_a_look_block_the_kit_block_follows_the_palette_block() -> None:
    lines = (stamp(REPORT, "harbor", HARBOR, kit=True) or "").splitlines()
    palette_end = lines.index("      /* palette end */")
    assert lines[palette_end + 1].startswith("      /* kit ")


def test_a_missing_stale_or_doubled_kit_block_is_only_a_warning() -> None:
    text = stamped()
    missing = stamp(REPORT, "harbor", HARBOR, LOOK) or ""
    twice = text.replace("    </style>", f"{kit.block()}\n    </style>")
    assert kit_issues(missing) == [
        ("kit.block.missing", "has no kit block; run mb fmt", True)
    ]
    assert kit_issues(twice) == [
        ("kit.block.duplicate", "has two kit blocks; run mb fmt", True)
    ]
    assert stamp(twice, "harbor", HARBOR, LOOK, kit=True) == text


@pytest.mark.parametrize(
    ("kind", "code"), [("kit", "kit.block.foreign"), ("look", "kit.look.foreign")]
)
def test_markers_around_own_css_beside_a_current_block_are_foreign_not_stale(
    kind: str, code: str
) -> None:
    text = stamped()
    lines = text.splitlines()
    start = next(n for n, line in enumerate(lines) if f"/* {kind} " in line)
    end = lines.index(f"      /* {kind} end */")
    own = [lines[start], "      .x { color: var(--mb-ink); }", lines[end]]
    style = lines.index("    </style>")
    text = "\n".join([*lines[:style], *own, *own, *lines[style:]]) + "\n"

    found = problems(text, "harbor", HARBOR, LOOK, kit=True)

    [finding] = [f for f in found if f.refusal.code.startswith("kit.")]
    assert finding.warning
    assert (finding.refusal.code, finding.refusal.value) == (code, 2)
    assert finding.line == style + 1
    fix = (
        f"remove the {kind} markers and keep the report's own CSS between them, then "
        "run mb fmt; mb fmt leaves these markers, as replacing them would delete "
        "that CSS"
    )
    assert finding.refusal.suggestion == fix
    # Taking the markers away passes.
    bare = "\n".join([*lines[:style], own[1], own[1], *lines[style:]]) + "\n"
    assert problems(bare, "harbor", HARBOR, LOOK, kit=True) == []


def test_an_earlier_cores_kit_block_is_stale_and_replaced(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    text = stamped()
    lines = text.splitlines()
    first, last = kit.spans(lines)[0]
    old_body = lines[first + 1 : last - 1]
    old = [lines[first].replace(kit.version(), "0.0.9"), *old_body, lines[last]]
    earlier = "\n".join([*lines[:first], *old, *lines[last + 1 :]]) + "\n"
    monkeypatch.setattr(kit, "EARLIER", frozenset({kit._digest(old_body)}))

    assert kit_issues(earlier) == [
        ("kit.block.stale", "kit block is stale; run mb fmt", True)
    ]
    assert strip_block(earlier) == REPORT
    assert stamp(earlier, "harbor", HARBOR, LOOK, kit=True) == text


def test_write_stamps_the_kit_block_and_a_missing_one_still_exits_0(
    acme: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = acme / "semantic/apps/flash.html"
    assert main(["--write", "stack.yml"]) == 0
    assert kit.block() in report.read_text()

    without = report.read_text().replace(kit.block() + "\n", "")
    report.write_text(without)
    capsys.readouterr()
    assert main(["--json", "semantic/apps/flash.html"]) == 0
    codes = [json.loads(line)["code"] for line in capsys.readouterr().out.splitlines()]
    assert "kit.block.missing" in codes
