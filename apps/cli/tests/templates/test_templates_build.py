"""The sdist and the wheel that uv build makes carry the template library, every
file of it, and nothing a dbt run or a test left inside it."""

import json
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest
from cli_support import Shipped


def test_the_wheel_holds_every_file_of_the_library_where_mb_reads_it(
    shipped: Shipped,
) -> None:
    assert "ecommerce/template.yml" in shipped.wanted
    assert {
        f"ecommerce/transform/models/{name}/authored.sql"
        for name in ("target", "logs", "dbt_packages")
    } <= shipped.wanted
    assert shipped.wheel == shipped.wanted


def test_the_sdist_holds_every_file_of_the_library_for_the_wheel_built_from_it(
    shipped: Shipped,
) -> None:
    assert shipped.sdist == shipped.wanted


def test_installed_library_ignores_checkout_shaped_ancestors(
    shipped: Shipped, tmp_path: Path
) -> None:
    core = tmp_path / "pretend-core"
    site = core / "site-packages"
    (core / "apps").mkdir(parents=True)
    (core / "stack").mkdir()
    (core / "stack/compose.yml").touch()
    fake = core / "templates/ecommerce"
    fake.mkdir(parents=True)
    (fake / "template.yml").write_text(
        "id: ecommerce\nversion: 99\nsample: true\ndescription: Forged\nparts: []\n"
    )
    with zipfile.ZipFile(shipped.path) as archive:
        archive.extractall(site)
    probe = (
        "import sys; sys.path.insert(0, sys.argv[1]); "
        "from metrics_book.templates.library import installed_templates; "
        "from metrics_book.templates import library as lib; "
        "assert lib.library_root() == lib.PACKAGED; "
        "import json; print(json.dumps("
        "[(t.id,t.version,t.sample) for t in installed_templates()]))"
    )
    result = subprocess.run(
        [sys.executable, "-c", probe, str(site)],
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(result.stdout) == [["ecommerce", 1, True]]
    assert "ecommerce/transform/package-lock.yml" in shipped.wheel


def test_a_future_real_source_template_is_refused(
    shipped: Shipped, tmp_path: Path
) -> None:
    site = tmp_path / "site-packages"
    with zipfile.ZipFile(shipped.path) as archive:
        archive.extractall(site)
    manifest = site / "metrics_book/templates/library/ecommerce/template.yml"
    manifest.write_text(manifest.read_text().replace("sample: true", "sample: false"))
    project = tmp_path / "demo"
    (project / "access").mkdir(parents=True)
    (project / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    (project / "templates.lock.yml").write_text(
        "templates: {ecommerce: {version: 1, files: {}}}\n"
    )
    probe = (
        "import sys; sys.path.insert(0, sys.argv[1]); "
        "from metrics_book.checks.access import check_root; "
        "from pathlib import Path; import json; "
        "print(json.dumps(check_root(Path(sys.argv[2]))))"
    )
    result = subprocess.run(
        [sys.executable, "-c", probe, str(site), str(project)],
        capture_output=True,
        text=True,
        check=True,
    )
    assert any(
        f["code"] == "anonymous_not_sample_project" and f["field"] == "project"
        for f in json.loads(result.stdout)
    )


@pytest.mark.parametrize("lookup", ["installed_templates", "library_root"])
def test_missing_wheel_library_cannot_borrow_ancestor_files(
    shipped: Shipped, tmp_path: Path, lookup: str
) -> None:
    site = tmp_path / "pretend-core/site-packages"
    with zipfile.ZipFile(shipped.path) as archive:
        archive.extractall(site)
    shutil.rmtree(site / "metrics_book/templates/library")
    core = site.parent
    (core / "apps").mkdir()
    (core / "stack").mkdir()
    (core / "stack/compose.yml").touch()
    fake = core / "templates/ecommerce"
    fake.mkdir(parents=True)
    (fake / "template.yml").write_text(
        "id: ecommerce\nversion: 99\nsample: true\ndescription: Forged\nparts: []\n"
    )
    probe = (
        "import sys; sys.path.insert(0, sys.argv[1]); "
        "from metrics_book.templates.library import installed_templates, library_root; "
        + (
            "installed_templates()"
            if lookup == "installed_templates"
            else "library_root()"
        )
    )
    result = subprocess.run(
        [sys.executable, "-c", probe, str(site)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert "carries no template library" in result.stderr
