"""A brand SVG in the project must be its checked tree: `mb check` fails on one
that is not, and `mb fmt` writes it as one."""

import os
from pathlib import Path

import pytest
from brand_support import make_project

from metrics_book.brand.__main__ import main as check_main
from metrics_book.brand.check import check_brand
from metrics_book.brand.format import main as format_main
from metrics_book.brand.svg import clean_svg
from metrics_book.checks.brand import is_brand_svg
from metrics_book.commands import fmt
from metrics_book.output import codes

HAND_WRITTEN = (
    b'<?xml version="1.0" encoding="UTF-8"?>\n<!-- exported by a tool -->\n'
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">'
    b"<title><![CDATA[Mark]]></title>"
    b"<rect width='10' height='10' fill='#2a78d6'/></svg>"
)


def test_check_fails_on_an_svg_that_is_not_its_checked_tree() -> None:
    checks = check_brand({}, {"mark.svg": HAND_WRITTEN})

    (failed,) = [c for c in checks if not c.passed]
    assert (failed.code, failed.field) == (codes.SVG_NOT_CLEAN, "brand/mark.svg")
    assert failed.suggestion == "run mb fmt"


def test_check_passes_an_svg_that_is_its_checked_tree() -> None:
    checks = check_brand({}, {"mark.svg": clean_svg(HAND_WRITTEN)})

    assert all(check.passed for check in checks)


def test_the_brand_check_run_by_mb_check_reports_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = make_project(tmp_path / "acme", {"mark.svg": HAND_WRITTEN})

    assert check_main([str(root / "brand/mark.svg")]) == 1
    assert "brand.svg.not_clean" in capsys.readouterr().out


def test_fmt_writes_an_svg_as_its_checked_tree(tmp_path: Path) -> None:
    root = make_project(tmp_path / "acme", {"mark.svg": HAND_WRITTEN})
    mark = root / "brand/mark.svg"

    assert format_main([str(mark)]) == 0

    assert mark.read_bytes() == clean_svg(HAND_WRITTEN)
    assert check_main([str(mark)]) == 0


def test_fmt_check_writes_nothing_and_fails(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = make_project(tmp_path / "acme", {"mark.svg": HAND_WRITTEN})
    mark = root / "brand/mark.svg"

    assert format_main(["--check", str(mark)]) == 1

    assert mark.read_bytes() == HAND_WRITTEN
    assert "run mb fmt" in capsys.readouterr().out


def test_fmt_leaves_an_svg_the_checks_refuse_as_it_is(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    bad = HAND_WRITTEN.replace(b"<rect", b"<script/><rect")
    root = make_project(tmp_path / "acme", {"mark.svg": bad})

    assert format_main([str(root / "brand/mark.svg")]) == 1

    assert (root / "brand/mark.svg").read_bytes() == bad
    assert "svg_element" in capsys.readouterr().out


def test_fmt_does_not_write_through_a_link(tmp_path: Path) -> None:
    root = make_project(tmp_path / "acme")
    victim = tmp_path / "victim.svg"
    victim.write_bytes(HAND_WRITTEN)
    (root / "brand").mkdir()
    os.symlink(victim, root / "brand/mark.svg")

    assert format_main([str(root / "brand/mark.svg")]) == 1

    assert victim.read_bytes() == HAND_WRITTEN


def test_the_brand_check_reports_a_link_in_brand_instead_of_skipping_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = make_project(tmp_path / "acme")
    victim = tmp_path / "victim.svg"
    victim.write_bytes(HAND_WRITTEN)
    (root / "brand").mkdir()
    os.symlink(victim, root / "brand/mark.svg")

    assert check_main([str(root / "brand/mark.svg")]) == 1
    assert "brand.symlink" in capsys.readouterr().out


def test_fmt_skips_a_file_outside_a_project(tmp_path: Path) -> None:
    folder = tmp_path / "brand"
    folder.mkdir()
    (folder / "mark.svg").write_bytes(HAND_WRITTEN)

    assert format_main([str(folder / "mark.svg")]) == 0

    assert (folder / "mark.svg").read_bytes() == HAND_WRITTEN


def test_mb_fmt_hands_brand_svgs_to_the_brand_formatter() -> None:
    (formatter,) = [f for f in fmt.FORMATTERS if f.name == "brand_svg"]

    assert "metrics_book.brand.format" in " ".join(formatter.argv)
    assert formatter.check_flags == ("--check",)
    assert formatter.owns(Path("brand/mark.svg"))
    assert not formatter.owns(Path("brand/mark.png"))
    assert not formatter.owns(Path("docs/mark.svg"))
    assert is_brand_svg(Path("examples/acme/brand/logo-dark.svg"))


def test_brand_check_does_not_ignore_a_dangling_report_link(tmp_path: Path) -> None:
    project = make_project(tmp_path / "acme")
    report = project / "semantic/apps/dangling.html"
    report.parent.mkdir(parents=True)
    report.symlink_to("missing.html")

    with pytest.raises(FileNotFoundError):
        check_main([str(report)])
