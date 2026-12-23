"""The api build decides who reads a restricted model on models the jobs image
compiled, and Docker may keep that compile from an earlier build. These hold the
proof that stands between the two: a compile of other files than the commit's is
refused, never used and never replaced by a manifest without compiled SQL.

model_domains_image_security_test.py proves the same through Docker's warm cache.
"""

import json
import shutil
import sys
from collections.abc import Callable
from dataclasses import fields
from pathlib import Path

import pytest
from testkit.cache import CHECKOUT

from metrics_book import dbt_paths, image_dbt, model_domains_catalog
from metrics_book.assets import ASSETS
from metrics_book.dbt_paths import INSTALL_PATH, check_dbt_paths
from metrics_book.dbt_rules import dialect
from metrics_book.dbt_rules.harness import Harness
from metrics_book.model_domains_catalog import COMPILED_FILE, FILE, MANIFEST, main
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError

FIXTURE = CHECKOUT / "stack/testkit/fixtures/restricted_domains"
ORDERS = "transform/models/sales/fct_orders.sql"


def _run(command: str, root: Path, output: Path, *more: str) -> int:
    output.mkdir(exist_ok=True)
    return image_dbt.main([command, str(root), "--output", str(output), *more])


def _compile(root: Path, state: Path) -> Path:
    """The jobs image's two cached steps. Returns the folder it copies to catalog/."""
    assert _run("inputs", root, state / "inputs") == 0
    compiled = state / "compiled"
    assert _run("compile", root, compiled, "--inputs", str(state / "inputs")) == 0
    return compiled


def _decide(root: Path, compiled: Path, output: Path) -> int:
    """The api image's model_domains stage."""
    shutil.rmtree(output, ignore_errors=True)
    output.mkdir()
    return main(
        [
            str(root),
            "--output",
            str(output),
            "--compiled",
            str(compiled / COMPILED_FILE),
        ]
    )


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """The restricted fixture, with a package file, and its one real compile."""
    base = tmp_path_factory.mktemp("compiled_models")
    root = base / "project"
    shutil.copytree(FIXTURE, root)
    shutil.copytree(ASSETS / "project/access/policies", root / "access/policies")
    (root / "transform/packages.yml").write_text("packages:\n  - local: helper\n")
    package = root / "transform/dbt_packages/helper"
    (package / "macros").mkdir(parents=True)
    (package / "dbt_project.yml").write_text(
        "name: helper\nversion: '1.0.0'\nconfig-version: 2\n"
    )
    (package / "macros/helper.sql").write_text("{% macro helper() %}1{% endmacro %}\n")
    return root, _compile(root, base)


@pytest.fixture
def project(built: tuple[Path, Path], tmp_path: Path) -> tuple[Path, Path]:
    """A copy to change, and the compile of the files before the change."""
    root = tmp_path / "project"
    shutil.copytree(built[0], root)
    # What the jobs image's own dbt parse leaves beside the models.
    (root / MANIFEST).parent.mkdir(parents=True)
    (root / MANIFEST).write_text('{"nodes": {}}')
    return root, built[1]


def test_the_compile_of_this_commits_files_decides(
    project: tuple[Path, Path], tmp_path: Path
) -> None:
    root, compiled = project

    assert _decide(root, compiled, tmp_path / "out") == 0

    document = json.loads((tmp_path / "out" / FILE).read_text())
    assert document["nodes"]["dbt_model:fct_cost"] == ["people"]
    assert document["nodes"]["dbt_model:fct_orders"] == []


def _write(name: str, text: str) -> Callable[[Path], object]:
    return lambda root: (root / name).write_text(text)


@pytest.mark.parametrize(
    "change, file",
    [
        pytest.param(
            _write(ORDERS, "select * from {{ ref('fct_pay') }}\n"), ORDERS, id="model"
        ),
        pytest.param(
            _write("transform/models/new.sql", "select 1 as id\n"),
            "transform/models/new.sql",
            id="added-model",
        ),
        pytest.param(lambda root: (root / ORDERS).unlink(), ORDERS, id="removed-model"),
        pytest.param(
            lambda root: (root / "transform/models/sources.yml").write_text(
                (root / "transform/models/sources.yml")
                .read_text()
                .replace("  - name: shop\n", "  - name: shop # hr\n")
            ),
            "transform/models/sources.yml",
            id="source",
        ),
        pytest.param(
            _write(
                "transform/dbt_packages/helper/macros/helper.sql",
                "{% macro helper() %}2{% endmacro %}\n",
            ),
            "transform/dbt_packages/helper/macros/helper.sql",
            id="package",
        ),
        pytest.param(
            lambda root: (root / "transform/models/link.sql").symlink_to(
                "sales/fct_orders.sql"
            ),
            "transform/models/link.sql",
            id="link",
        ),
    ],
)
def test_a_compile_of_other_files_is_refused(
    project: tuple[Path, Path],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    change: Callable[[Path], object],
    file: str,
) -> None:
    root, compiled = project
    change(root)

    assert _decide(root, compiled, tmp_path / "out") == 1

    error = capsys.readouterr().err
    assert error.startswith(f"{codes.DOMAINS_COMPILED_OUTDATED}: {file}: ")
    assert "(1 differ)" in error and "Run mb build again" in error
    assert list((tmp_path / "out").iterdir()) == []


@pytest.mark.parametrize(
    "record",
    [
        None,
        "{",
        "[]",
        '{"version": 1}',
        '{"version": 1, "warehouse": "duckdb", "files": [], "manifest": {}}',
        '{"nodes": {}}',
    ],
)
def test_a_missing_or_unreadable_compile_is_refused(
    project: tuple[Path, Path],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    record: str | None,
) -> None:
    """Neither the parse's manifest nor a compile made there stands in for it."""
    root, _ = project
    monkeypatch.setattr(
        model_domains_catalog,
        "compiled_manifest",
        lambda *_: pytest.fail("the deciding step compiled"),
    )
    compiled = tmp_path / "compiled"
    compiled.mkdir()
    if record is not None:
        (compiled / COMPILED_FILE).write_text(record)

    assert _decide(root, compiled, tmp_path / "out") == 1

    assert f"{codes.DOMAINS_COMPILED_OUTDATED}: catalog/" in capsys.readouterr().err
    assert list((tmp_path / "out").iterdir()) == []


def test_a_compile_for_another_warehouse_is_refused(
    project: tuple[Path, Path],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root, compiled = project
    monkeypatch.setattr(
        model_domains_catalog, "project_warehouse", lambda _: "bigquery"
    )

    assert _decide(root, compiled, tmp_path / "out") == 1

    error = capsys.readouterr().err
    assert f"{codes.DOMAINS_COMPILED_OUTDATED}: stack.yml:warehouse.type: " in error


def test_a_domain_restricted_since_the_compile_is_never_left_open(
    project: tuple[Path, Path], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Before it, no compile was needed, so the cached step wrote none."""
    root, _ = project
    domains = root / "access/domains.yml"
    closed = domains.read_text()
    domains.write_text(closed.replace("    restricted: true\n", ""))
    before = _compile(root, tmp_path)
    assert list(before.iterdir()) == []
    assert _decide(root, before, tmp_path / "out") == 0
    domains.write_text(closed)

    assert _decide(root, before, tmp_path / "out") == 1

    assert codes.DOMAINS_COMPILED_OUTDATED in capsys.readouterr().err


def test_the_compiles_inputs_change_only_with_the_two_answers(
    project: tuple[Path, Path], tmp_path: Path
) -> None:
    """Docker keys the compile by this file: the same bytes keep it, so it may not
    miss a first restricted domain or another warehouse."""
    root, _ = project
    stack = root / "stack.yml"
    stack.write_text((CHECKOUT / "examples/ecommerce/stack.yml").read_text())

    def inputs() -> dict[str, object]:
        assert _run("inputs", root, tmp_path / "inputs") == 0
        read: dict[str, object] = json.loads(
            (tmp_path / "inputs" / image_dbt.INPUTS_FILE).read_text()
        )
        return read

    assert inputs() == {"restricted": True, "warehouse": "duckdb"}
    domains = root / "access/domains.yml"
    domains.write_text(domains.read_text().replace("sales@", "orders@"))
    stack.write_text(stack.read_text().replace("name: ", "name: other_", 1))
    assert inputs() == {"restricted": True, "warehouse": "duckdb"}
    domains.write_text(domains.read_text().replace("    restricted: true\n", ""))
    assert inputs() == {"restricted": False, "warehouse": None}


@pytest.mark.parametrize(
    "project_file, line, field",
    [
        ("dbt_project.yml", 'model-paths: ["../semantic"]', "model-paths"),
        ("dbt_project.yml", "macro-paths: [macros, /tmp]", "macro-paths"),
        (
            "dbt_project.yml",
            "seed-paths: [\"{{ env_var('SEEDS', '../terms') }}\"]",
            "seed-paths",
        ),
        (
            "dbt_packages/helper/dbt_project.yml",
            "model-paths: [../../../semantic]",
            "model-paths",
        ),
        # dbt renders a comment away, so the text alone looked like a folder inside.
        (
            "dbt_project.yml",
            'macro-paths: [macros, "{# shared #}../jobs/macros"]',
            "macro-paths",
        ),
        (
            "dbt_packages/helper/dbt_project.yml",
            'macro-paths: ["{# x #}/jobs/macros"]',
            "macro-paths",
        ),
        # `..` goes up from where the link leads, not from where it stands.
        (
            "dbt_project.yml",
            'macro-paths: [macros, "models/deep/link/../jobs/macros"]',
            "macro-paths",
        ),
        # Rendering drops the line break, which hid the `..` and the link's name.
        (
            "dbt_project.yml",
            'macro-paths: ["models/deep/link/..\\n"]',
            "macro-paths",
        ),
        ("dbt_project.yml", 'macro-paths: ["macros\\r\\n"]', "macro-paths"),
        ("dbt_project.yml", 'macro-paths: ["\\x2e\\x2e/jobs"]', "macro-paths"),
        ("dbt_project.yml", "macro-paths: [macros/..]", "macro-paths"),
        ("dbt_project.yml", "macro-paths: ../jobs/macros", "macro-paths"),
        ("dbt_project.yml", "macro-paths: [[../jobs/macros]]", "macro-paths"),
        ("dbt_project.yml", "macro_paths: [../jobs/macros]", "macro_paths"),
        ("dbt_project.yml", "macro-paths: [~/macros]", "macro-paths"),
        ("dbt_project.yml", "macro-paths: ['..\\jobs\\macros']", "macro-paths"),
        ("dbt_project.yml", "macro-paths: ['../*/macros']", "macro-paths"),
        ("dbt_project.yml", 'macro-paths: [""]', "macro-paths"),
        # A closing brace alone already sends the value through dbt's Jinja.
        ("dbt_project.yml", 'macro-paths: ["macros#}"]', "macro-paths"),
        # Every other key of dbt 1.12 that names folders to read.
        *(
            ("dbt_project.yml", f"{key}: [../jobs]", key)
            for key in (
                "analysis-paths",
                "asset-paths",
                "data-paths",
                "docs-paths",
                "function-paths",
                "osi-paths",
                "snapshot-paths",
                "source-paths",
                "test-paths",
            )
        ),
        # The paths of packages installed elsewhere would not be read here.
        *(
            ("dbt_project.yml", f"packages-install-path: {value}", INSTALL_PATH)
            for value in (
                "../jobs/packages",
                "vendored",
                "\"{{ env_var('X', 'dbt_packages') }}\"",
            )
        ),
    ],
)
def test_a_dbt_path_that_leaves_transform_is_refused(
    project: tuple[Path, Path],
    capsys: pytest.CaptureFixture[str],
    project_file: str,
    line: str,
    field: str,
) -> None:
    root, _ = project
    (root / "transform/models/deep").mkdir()
    (root / "transform/models/deep/link").symlink_to("../..")
    assert image_dbt.main(["paths", str(root)]) == 0
    with (root / "transform" / project_file).open("a") as file:
        file.write(f"\n{line}\n")

    assert image_dbt.main(["paths", str(root)]) == 1

    refusal = json.loads(capsys.readouterr().err)
    assert refusal["code"] == codes.BUILD_DBT_PATH_OUTSIDE
    assert refusal["field"] == f"transform/{project_file}:{field}"
    if field == INSTALL_PATH:
        assert "packages-install-path: dbt_packages" in refusal["suggestion"]


def test_every_folder_key_of_dbt_is_held_to_transform() -> None:
    """A dbt upgrade that adds a key fails here until someone reads what it does.
    dbt writes to the target and the log path, which each run sets itself."""
    from dbt.contracts.project import Project

    keys = {
        field.metadata.get("alias") or Project.Config.aliases.get(field.name)
        for field in fields(Project)
        if field.name.endswith(("_path", "_paths"))
    }

    held = {
        name
        for _, name, _ in dbt_paths._dbt_paths({str(key): "models" for key in keys})
    }
    assert keys - held == {"target-path", "log-path"}


HELPER = "transform/dbt_packages/helper/dbt_project.yml"
OWN = "transform/dbt_project.yml"


def _image_refusal(
    root: Path, capsys: pytest.CaptureFixture[str], code: str = ""
) -> dict[str, str]:
    """What the image step alone refuses, with the check of the text left out: that
    one reads the file by other rules than dbt, so it may miss what dbt sees."""
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(image_dbt, "check_dbt_paths", lambda _: None)
        assert image_dbt.main(["paths", str(root)]) == 1
    refusal: dict[str, str] = json.loads(capsys.readouterr().err)
    assert refusal["code"] == (code or codes.BUILD_DBT_PATH_OUTSIDE)
    return refusal


@pytest.mark.parametrize("file", [OWN, HELPER])
@pytest.mark.parametrize("space", ["\u00a0", "\u3000", "\n\u2003 "])
@pytest.mark.parametrize("quote", ['"', "'"])
def test_a_space_dbt_strips_hides_no_path(
    project: tuple[Path, Path],
    capsys: pytest.CaptureFixture[str],
    file: str,
    space: str,
    quote: str,
) -> None:
    """YAML reads the space as the start of a key with the quotes in it, and dbt
    strips it first and reads the path."""
    root, _ = project
    line = f"{space}{quote}macro-paths{quote}: [macros, ../../../jobs]\n"
    (root / file).write_text(line + (root / file).read_text(), encoding="utf-8")

    with pytest.raises(RefusalError) as caught:
        check_dbt_paths(root)

    assert caught.value.refusals[0].field == f"{file}:macro-paths"
    assert _image_refusal(root, capsys)["field"] == f"{file}:macro-paths"


@pytest.mark.parametrize("file", [OWN, HELPER])
@pytest.mark.parametrize("key", ["\u00a0macro-paths", "macro\u2010paths", "macro\tx"])
def test_a_key_that_is_not_plain_ascii_is_refused(
    project: tuple[Path, Path],
    capsys: pytest.CaptureFixture[str],
    file: str,
    key: str,
) -> None:
    root, _ = project
    with (root / file).open("a", encoding="utf-8") as text:
        text.write(f"\n{json.dumps(key)}: [macros]\n")

    with pytest.raises(RefusalError) as caught:
        check_dbt_paths(root)

    assert caught.value.refusals[0].field == f"{file}:{key!a}"
    assert _image_refusal(root, capsys)["field"] == f"{file}:{key!a}"


@pytest.mark.parametrize("file", [OWN, HELPER])
def test_the_image_step_believes_dbts_reading(
    project: tuple[Path, Path],
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    file: str,
) -> None:
    """Whatever the next way is to write a path this repository reads as another: the
    text here is harmless, and only what dbt's loader returns leads out."""
    from dbt.config import project as dbt_project

    root, _ = project
    load = dbt_project.load_raw_project

    def differs(folder: str) -> dict[str, object]:
        document: dict[str, object] = load(folder)
        if Path(folder) == (root / file).parent:
            document["macro-paths"] = ["../jobs/macros"]
        return document

    monkeypatch.setattr(dbt_project, "load_raw_project", differs)
    check_dbt_paths(root)

    assert image_dbt.main(["paths", str(root)]) == 1

    refusal = json.loads(capsys.readouterr().err)
    assert refusal["code"] == codes.BUILD_DBT_PATH_OUTSIDE
    assert refusal["field"] == f"{file}:macro-paths"
    assert refusal["value"] == "../jobs/macros"


@pytest.mark.parametrize("text", ["name: [\n", "- name\n", "name: !!timestamp x\n"])
def test_a_file_dbt_cannot_load_is_refused(
    project: tuple[Path, Path], capsys: pytest.CaptureFixture[str], text: str
) -> None:
    root, _ = project
    (root / HELPER).write_text(text)

    assert _image_refusal(root, capsys, codes.PROJECT_UNUSABLE)["field"] == HELPER


@pytest.mark.parametrize(
    "flags, field",
    [
        ("{v2_parser: sh -c true}", "v2_parser"),
        ("{use_v2_parser: true}", "use_v2_parser"),
        ("{send_anonymous_usage_stats: false, 'V2-Parser ': x}", "V2-Parser "),
    ],
)
def test_a_parser_command_is_refused(
    project: tuple[Path, Path],
    capsys: pytest.CaptureFixture[str],
    flags: str,
    field: str,
) -> None:
    """dbt runs v2_parser as a command, which may read what the stage cannot see."""
    root, _ = project
    with (root / OWN).open("a") as text:
        text.write(f"\nflags: {flags}\n")

    with pytest.raises(RefusalError) as caught:
        check_dbt_paths(root)

    assert caught.value.refusals[0].field == f"{OWN}:flags.{field}"
    assert _image_refusal(root, capsys)["field"] == f"{OWN}:flags.{field}"


def test_a_package_may_use_yaml_that_only_dbt_accepts(
    project: tuple[Path, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    """Its user cannot edit it. A path it leads out by is refused all the same."""
    root, _ = project
    package = root / HELPER
    package.write_text(
        "name: helper\nversion: '1.0.0'\nmacro-paths: [lib]\nmacro-paths: [macros]\n"
        "vars: &shared {model-paths: [models]}\n<<: *shared\n"
        # dbt reads the flags of the project it runs, never a package's.
        "flags: {use_v2_parser: true}\n"
    )
    check_dbt_paths(root)
    assert image_dbt.main(["paths", str(root)]) == 0

    package.write_text(package.read_text().replace("[models]", "[../../../jobs]"))

    with pytest.raises(RefusalError):
        check_dbt_paths(root)
    assert _image_refusal(root, capsys)["field"] == f"{HELPER}:model-paths"


def test_dbt_opens_a_path_without_braces_as_it_is_written() -> None:
    """The check holds the value dbt loads, which dbt then renders."""
    from dbt.config.renderer import DbtProjectYamlRenderer

    renderer = DbtProjectYamlRenderer()
    for path in ("macros", "'../jobs'", '"../jobs"', "5", "docs/*", "a # b", "$HOME"):
        assert renderer.render_value(path) == path


def test_a_dbt_path_inside_transform_passes(project: tuple[Path, Path]) -> None:
    root, _ = project
    (root / "transform/shared").symlink_to("macros")
    with (root / "transform/dbt_project.yml").open("a") as file:
        file.write(
            "\nmodel-paths: [models, ./more/models/]\nmacro-paths: [shared, macros]\n"
            "docs-paths: ['docs/*', .]\nasset-paths:\nanalysis-paths: []\n"
            "packages-install-path: ./dbt_packages/\ntarget-path: target\n"
        )

    assert image_dbt.main(["paths", str(root)]) == 0


def test_a_link_that_leaves_transform_is_refused(
    project: tuple[Path, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    root, _ = project
    (root / "transform/models/inside.sql").symlink_to("sales/fct_orders.sql")
    assert image_dbt.main(["paths", str(root)]) == 0
    (root / "transform/models/outside.sql").symlink_to("../../semantic/a.sql")

    assert image_dbt.main(["paths", str(root)]) == 1

    refusal = json.loads(capsys.readouterr().err)
    assert refusal["code"] == codes.BUILD_DBT_PATH_OUTSIDE
    assert refusal["field"] == "transform/models/outside.sql"


def test_the_compile_finds_no_module_in_transform(
    project: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A run's `dbt` does not look for modules in its working directory, so a Python
    file in transform/ must not change what the compile answers either."""
    root, _ = project
    searched: list[str] = []

    def compile_project(harness: Harness) -> dict[str, object]:
        path = harness.run(
            [sys.executable, "-c", "import json, sys; print(json.dumps(sys.path))"],
            what="python",
        )
        searched.extend(json.loads(path.stdout))
        return {}

    monkeypatch.setattr(dialect, "compile_project", compile_project)
    model_domains_catalog.compiled_manifest(root, "duckdb")

    transform = (root / "transform").resolve()
    assert searched
    assert "" not in searched
    assert transform not in [Path(each).resolve() for each in searched]
