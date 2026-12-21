import json
from pathlib import Path

import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output.dry_run import contents
from metrics_book.templates.library import find_template
from metrics_book.templates.look import load_look

REPOSITORY = Path(__file__).resolve().parents[4]


@pytest.fixture
def project(tmp_path: Path) -> Path:
    return testkit.project(tmp_path / "project")


def look(project: Path, *extra: str) -> tuple[int, dict[str, object]]:
    arguments = ["templates", "look", "ecommerce", "--project", str(project), "--json"]
    result = CliRunner().invoke(app, [*arguments, *extra])
    return result.exit_code, json.loads(result.stdout)


def test_the_look_is_written_whole_and_once(project: Path) -> None:
    shipped = load_look(find_template("ecommerce"))
    assert shipped is not None

    code, document = look(project)

    assert code == 0, document
    assert document["changed"] == sorted([*shipped.files, "stack.yml"])
    for name, source in shipped.files.items():
        assert (project / name).read_bytes() == source.read_bytes()
    assert shipped.worn_by(yaml.safe_load((project / "stack.yml").read_text()))
    assert look(project)[1]["changed"] == []


def test_a_dry_run_names_binary_files_and_writes_nothing(project: Path) -> None:
    before = contents(project)

    code, document = look(project, "--dry-run")

    assert code == 0, document
    assert contents(project) == before
    assert "+palette: ecommerce\n" in str(document["diff"])
    picture = find_template("ecommerce").root / "look/brand/sign-in.jpg"
    assert f"+binary, {picture.stat().st_size} bytes, sha256 " in str(document["diff"])


def test_a_look_taken_before_plain_tile_labels_is_told_the_one_key_to_set(
    project: Path,
) -> None:
    assert look(project)[0] == 0
    stack = project / "stack.yml"
    text = stack.read_text()
    assert "label: plain" in text
    stack.write_text(text.replace("label: plain", "label: dotted"))

    code, refused = look(project)

    assert code != 0 and refused["ok"] is False, refused
    assert "label: plain under components.kpi_tiles" in json.dumps(refused)


@pytest.mark.parametrize("label", ["plain", "dotted"])
def test_a_tile_layout_of_the_projects_own_is_no_old_label(
    project: Path, label: str
) -> None:
    assert look(project)[0] == 0
    stack = project / "stack.yml"
    text = stack.read_text()
    own = "layout: joined, change: inline, label: " + label
    assert "layout: cards, change: inline, label: plain" in text
    stack.write_text(text.replace("layout: cards, change: inline, label: plain", own))

    code, refused = look(project)

    assert code != 0 and refused["ok"] is False, refused
    assert "label: plain" not in json.dumps(refused)


@pytest.mark.parametrize("own", ["name", "palette", "logo", "file"])
def test_a_brand_of_the_projects_own_is_never_replaced(project: Path, own: str) -> None:
    stack = project / "stack.yml"
    if own == "name":
        stack.write_text(stack.read_text() + "\nbrand:\n  name: Acme Metrics\n")
    elif own == "palette":
        stack.write_text(stack.read_text() + "\npalette: harbor\n")
    elif own == "logo":
        (project / "brand").mkdir(exist_ok=True)
        (project / "brand/logo.svg").write_text("<svg/>")
    else:
        (project / "palettes").mkdir(exist_ok=True)
        (project / "palettes/ecommerce.yml").write_text("extends: harbor\n")
    before = contents(project)

    code, document = look(project)

    assert code == 1
    refusals = document["refusals"]
    assert isinstance(refusals, list)
    assert [(each["code"], each["field"]) for each in refusals] == [
        ("template.refused", "palettes/ecommerce.yml" if own == "file" else "brand")
    ]
    assert contents(project) == before


@pytest.mark.parametrize("extra", [(), ("--dry-run",)], ids=["real", "dry_run"])
@pytest.mark.parametrize("where", ["outside", "inside"])
@pytest.mark.parametrize("linked", ["stack.yml", "brand"])
def test_a_link_is_never_written_through(
    project: Path, linked: str, where: str, extra: tuple[str, ...]
) -> None:
    home = project.parent if where == "outside" else project
    target = home / f"real-{linked}"
    if linked == "brand":
        target.mkdir()
        before = b""
    else:
        (project / linked).rename(target)
        before = target.read_bytes()
    (project / linked).symlink_to(target)

    code, document = look(project, *extra)

    assert code == 1, document
    refusals = document["refusals"]
    assert isinstance(refusals, list)
    assert [(each["code"], each["field"]) for each in refusals] == [
        ("template.refused", linked)
    ]
    assert refusals[0]["suggestion"] == (
        f"Replace {linked} with a copy of what it links to."
    )
    if linked == "brand":
        assert list(target.iterdir()) == []
    else:
        assert target.read_bytes() == before


@pytest.mark.parametrize(
    "ending", ["palette: bottle", "brand: {}", "palette: bottle\n"]
)
def test_the_default_written_out_is_replaced(project: Path, ending: str) -> None:
    stack = project / "stack.yml"
    stack.write_text(f"{stack.read_text()}{ending}")

    assert look(project)[0] == 0
    assert stack.read_text().count("palette:") == 1


def test_the_advice_for_a_changed_palette_puts_the_look_back(project: Path) -> None:
    shipped = load_look(find_template("ecommerce"))
    assert shipped is not None
    look(project)
    palette = project / "palettes/ecommerce.yml"
    palette.write_text("extends: harbor\n")
    code, document = look(project)
    assert code == 1
    assert "Move palettes/ecommerce.yml outside" in json.dumps(document["refusals"])

    palette.rename(project.parent / "moved.yml")

    assert look(project)[1]["changed"] == ["palettes/ecommerce.yml"]
    assert palette.read_bytes() == shipped.files["palettes/ecommerce.yml"].read_bytes()


def test_install_leaves_the_look_out() -> None:
    template = find_template("ecommerce")
    shipped = load_look(template)
    assert shipped is not None
    assert not shipped.files.keys() & template.files().keys()


def test_every_font_ships_with_its_licence() -> None:
    fonts = find_template("ecommerce").root / "look/brand/fonts"
    families = {path.name.split("-")[0] for path in fonts.glob("*.woff2")}
    assert families == {path.stem for path in fonts.glob("*.LICENSE")}
    for family in families:
        assert "SIL OPEN FONT LICENSE" in (fonts / f"{family}.LICENSE").read_text()


def test_the_example_wears_the_look() -> None:
    example = REPOSITORY / "examples/ecommerce"
    shipped = load_look(find_template("ecommerce"))
    assert shipped is not None
    assert shipped.worn_by(yaml.safe_load((example / "stack.yml").read_text()))
    for name, source in shipped.files.items():
        assert (example / name).read_bytes() == source.read_bytes(), name
