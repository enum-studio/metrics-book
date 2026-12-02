import runpy
from pathlib import Path

from metrics_book.brand.png import read

ROOT = Path(__file__).resolve().parents[4]
SCRIPT = ROOT / "apps/cli/scripts/site_social.py"


def test_the_sites_preview_images_are_the_scripts_output() -> None:
    wanted = runpy.run_path(str(SCRIPT), run_name="site_social")["wanted"]()

    assert {path.name for path in wanted} == {"og.png", "og-github.png"}
    for path, data in wanted.items():
        assert path.is_file() and path.read_bytes() == data, (
            f"{path.relative_to(ROOT)} is stale: "
            "uv run python apps/cli/scripts/site_social.py"
        )


def test_the_preview_images_have_the_sizes_their_tags_and_github_ask_for() -> None:
    public = ROOT / "apps/site/public"
    sizes = {
        name: (image.width, image.height)
        for name in ("og.png", "og-github.png")
        for image in [read((public / name).read_bytes())]
    }

    assert sizes == {"og.png": (1200, 630), "og-github.png": (1280, 640)}
