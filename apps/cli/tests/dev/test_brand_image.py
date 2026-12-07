import json
import re
from collections.abc import Callable
from pathlib import Path

import pytest
from dev_support import FakeExecutor, set_brand

from metrics_book.brand import BrandError
from metrics_book.brand.svg import clean_svg
from metrics_book.dev.brand_image import STAGE, stage_brand
from metrics_book.dev.images import build_images
from metrics_book.dev.workspace import locate
from metrics_book.output import codes
from metrics_book.palettes.render import stylesheet
from metrics_book.palettes.resolve import resolve_project

MARK = clean_svg(
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">'
    b'<rect width="10" height="10" fill="#2a78d6"/></svg>'
)
SERVED = {
    "brand.json",
    "palette.css",
    "look.css",
    "favicon.svg",
    "favicon.ico",
    "apple-touch-icon.png",
    "icon-192.png",
    "icon-512.png",
    "icon-maskable-512.png",
    "social.png",
    "logo.svg",
    "logo-dark.svg",
    "mark.svg",
    "mark-dark.svg",
}


def names(folder: Path) -> set[str]:
    return {file.name for file in folder.iterdir()}


def test_a_project_with_no_brand_is_baked_as_the_core_ships_it(acme: Path) -> None:
    folder = stage_brand(acme)

    assert folder == acme / STAGE
    assert names(folder) == SERVED
    document = json.loads((folder / "brand.json").read_text())
    assert document["name"] == "Metrics Book"
    assert document["paths"]["mark"] == "/brand/mark.svg"
    assert (folder / "palette.css").read_text() == stylesheet(resolve_project(acme)[1])


def test_brand_json_holds_the_settings_and_a_path_for_each_file(acme: Path) -> None:
    set_brand(
        acme,
        name="Acme Metrics",
        locale="da-DK",
        currency="DKK",
        sign_in_line="'Sign in with your Acme account.'",
        support="data-help@acme.example",
    )
    (acme / "brand").mkdir()
    (acme / "brand/mark.svg").write_bytes(MARK)

    folder = stage_brand(acme)

    document = json.loads((folder / "brand.json").read_text())
    assert {
        key: value
        for key, value in document.items()
        if key
        not in ("modes", "default_mode", "density", "components", "font_files", "kit")
    } | {"paths": None} == {
        "name": "Acme Metrics",
        "font": "inter",
        "locale": "da-DK",
        "currency": "DKK",
        "week_starts": "monday",
        "sign_in_line": "Sign in with your Acme account.",
        "support": "mailto:data-help@acme.example",
        "paths": None,
    }
    # The project gave a light mark only, so there is no dark one to name.
    assert "mark_dark" not in document["paths"]
    assert (folder / "mark.svg").read_bytes() == MARK
    for path in document["paths"].values():
        assert (folder / path.removeprefix("/brand/")).is_file()


def test_a_second_build_leaves_nothing_of_the_first(acme: Path) -> None:
    stage_brand(acme)
    (acme / STAGE / "evil.html").write_text("<script>1</script>")

    assert names(stage_brand(acme)) == SERVED


@pytest.mark.parametrize(
    ("prepare", "expected"),
    [
        (
            lambda project: set_brand(project, currency="DKR", name="x" * 41),
            {codes.CURRENCY_UNKNOWN, codes.NAME_LENGTH},
        ),
        (
            lambda project: (
                (project / "brand").mkdir(),
                (project / "brand/mark.svg").write_bytes(MARK + b" " * 2**20),
            ),
            {codes.SVG_TOO_LARGE},
        ),
        (
            lambda project: (
                (project / "brand").mkdir(),
                (project / "brand/logo.png").write_bytes(b"not a png"),
            ),
            {codes.PNG_INVALID},
        ),
    ],
    ids=["settings", "oversized file", "wrong type"],
)
def test_a_bad_brand_stops_the_build_before_any_image(
    acme: Path,
    executor: FakeExecutor,
    prepare: Callable[[Path], object],
    expected: set[str],
) -> None:
    prepare(acme)

    with pytest.raises(BrandError) as refused:
        build_images(locate(acme), executor)

    assert {refusal.code for refusal in refused.value.refusals} >= expected
    assert executor.runs() == []


def test_only_the_api_image_gets_the_baked_brand(
    acme: Path, executor: FakeExecutor
) -> None:
    build_images(locate(acme), executor)

    contexts = [
        [a for a in call.argv if a.startswith("brand=")] for call in executor.runs()
    ]
    # The jobs image builds first; the api image bakes its model_domains.json.
    assert contexts == [[], [f"brand={acme.resolve() / STAGE}"], [], []]


def test_the_api_dockerfile_copies_the_brand_from_the_named_context(
    repo_root: Path,
) -> None:
    text = (repo_root / "stack/project/api.Dockerfile").read_text()

    assert re.search(
        r"^COPY --from=brand --chmod=u=rwX,go=rX / /project/brand/$", text, re.M
    )
