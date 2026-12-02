"""dbt-project-evaluator is run as a package of the project. The real one comes
from dbt's hub, so these use a local package of the same name with two rules in
the evaluator's shape: a model of findings, and a test that wants it empty."""

import subprocess
from dataclasses import replace
from pathlib import Path

import pytest
from dbt_rules_support import local_package, requires_local, write_project

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import ExceptionRecord
from metrics_book.conventions.model import DEFAULTS
from metrics_book.dbt_rules.evaluator import EVALUATOR_PACKAGE, evaluator_failures
from metrics_book.dbt_rules.harness import Harness, dev_harness
from metrics_book.dbt_rules.modes import evaluator_findings
from metrics_book.dbt_rules.rules import Failure

EVALUATOR_FILES = {
    "macros/rows_are_findings.sql": (
        "{% test rows_are_findings(model) %}select * from {{ model }}{% endtest %}\n"
    ),
    "models/fct_broken_names.sql": (
        "select 'stg_acme__x' as resource_name, 'models/x.yml' as current_file_path, "
        "'wrong' as reason\n"
    ),
    "models/fct_clean_names.sql": "select 'x' as resource_name where false\n",
    "models/fct_model_directories.sql": (
        "select 'stg_acme__y' as resource_name, 'models/y.sql' as current_file_path\n"
    ),
    "models/rules.yml": """\
models:
  - name: fct_broken_names
    description: This finds every
      name that is wrong.
    config:
      materialized: {materialized}
    data_tests:
      - rows_are_findings:
          config:
            severity: {severity}
  - name: fct_clean_names
    description: This finds nothing.
    config:
      materialized: {materialized}
    data_tests:
      - rows_are_findings:
          config:
            severity: {severity}
  - name: fct_model_directories
    description: This finds every model in a folder named for its source.
    config:
      materialized: {materialized}
    data_tests:
      - rows_are_findings:
          config:
            severity: {severity}
""",
}


def installed(project: Path, package: Path) -> Path:
    """The project with package in dbt_packages/, as dbt deps installs a local one: a
    link named for the package. The harness then runs no deps of its own;
    test_a_finding_in_an_installed_package_names_its_file_from_the_project_root
    installs through dbt deps."""
    folder = project / "dbt_packages"
    folder.mkdir()
    (folder / EVALUATOR_PACKAGE).symlink_to(package, target_is_directory=True)
    return project


def failures_with_severity(
    tmp_path: Path, severity: str, materialized: str
) -> list[Failure]:
    files = {
        path: text.replace("{severity}", severity).replace(
            "{materialized}", materialized
        )
        for path, text in EVALUATOR_FILES.items()
    }
    evaluator = local_package(tmp_path / "evaluator", "dbt_project_evaluator", files)
    project = write_project(
        tmp_path / "acme",
        {"packages.yml": requires_local(evaluator), "models/ok.sql": "select 1 as a\n"},
    )
    with dev_harness(installed(project, evaluator)) as harness:
        return evaluator_failures(harness, project)


@pytest.mark.parametrize(
    ("severity", "materialized"), [("warn", "view"), ("error", "table")]
)
def test_a_rule_with_rows_fails_for_each_row_whatever_its_severity_and_kind(
    tmp_path: Path, severity: str, materialized: str
) -> None:
    (failure,) = failures_with_severity(tmp_path, severity, materialized)

    assert failure.file == (tmp_path / "acme/models/x.yml").as_posix()
    assert failure.subject == "stg_acme__x"
    # The one failure is the proof that fct_model_directories, which also has rows,
    # is left out with its test.
    assert failure.message == (
        "fct_broken_names: This finds every name that is wrong. (reason=wrong)"
    )


INSTALLED_RULES = {
    "macros/rows_are_findings.sql": EVALUATOR_FILES["macros/rows_are_findings.sql"],
    # The shape of the real rules: fct_source_directories names the file the
    # evaluator read, relative to its package; fct_sources_without_freshness
    # names no file at all.
    "models/fct_wrong_places.sql": """\
select
    'stg_pkg_base__things' as resource_name,
    'models/pkg_base/staging/stg_pkg_base__things.sql' as current_file_path
union all
select 'shop.things', 'models/sources/shop/sources.yml'
union all
select 'ok', 'models/ok.sql'
""",
    "models/fct_unfresh.sql": "select 'shop.things' as resource_name\n",
    "models/rules.yml": """\
models:
  - name: fct_wrong_places
    description: This finds every file in the wrong place.
    data_tests: [rows_are_findings]
  - name: fct_unfresh
    description: This finds every source without freshness.
    data_tests: [rows_are_findings]
""",
}


def test_a_finding_in_an_installed_package_names_its_file_from_the_project_root(
    tmp_path: Path,
) -> None:
    evaluator = local_package(
        tmp_path / "evaluator", "dbt_project_evaluator", INSTALLED_RULES
    )
    # A local package in the project: its files are not at a path from the root.
    installed = local_package(
        tmp_path / "acme/packages/templates/pkg",
        "pkg",
        {
            "models/pkg_base/staging/stg_pkg_base__things.sql": "select 1 as id\n",
            "models/sources/shop/sources.yml": (
                "sources:\n  - name: shop\n    tables:\n      - name: things\n"
            ),
        },
    )
    project = write_project(
        tmp_path / "acme",
        {
            "packages.yml": requires_local(evaluator, installed),
            "models/ok.sql": "select 1 as a\n",
        },
    )

    with dev_harness(project) as harness:
        failures = evaluator_failures(harness, project)

    package = f"{project}/packages/templates/pkg"
    assert sorted((failure.subject, failure.file) for failure in failures) == [
        ("ok", f"{project}/models/ok.sql"),
        ("shop.things", f"{package}/models/sources/shop/sources.yml"),
        ("shop.things", f"{package}/models/sources/shop/sources.yml"),
        (
            "stg_pkg_base__things",
            f"{package}/models/pkg_base/staging/stg_pkg_base__things.sql",
        ),
    ]


def dbt_verbs(monkeypatch: pytest.MonkeyPatch, *, run: bool) -> list[str]:
    """The first word of each dbt call a harness makes. With run=False none reaches
    dbt: a stand-in answers each with success."""
    verbs: list[str] = []
    real = Harness.dbt

    def dbt(
        self: Harness, *arguments: str, check: bool = True
    ) -> subprocess.CompletedProcess[str]:
        verbs.append(arguments[0])
        if run:
            return real(self, *arguments, check=check)
        return subprocess.CompletedProcess(arguments, 0, "")

    monkeypatch.setattr(Harness, "dbt", dbt)
    return verbs


def test_a_project_with_no_models_has_nothing_to_evaluate_and_is_not_built(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    evaluator = local_package(
        tmp_path / "evaluator", EVALUATOR_PACKAGE, INSTALLED_RULES
    )
    project = write_project(
        tmp_path / "acme", {"packages.yml": requires_local(evaluator)}
    )
    verbs = dbt_verbs(monkeypatch, run=True)

    with dev_harness(installed(project, evaluator)) as harness:
        failures = evaluator_failures(harness, project)

    assert (failures, "build" in verbs) == ([], False)


def test_models_without_the_evaluator_in_the_packages_are_one_finding_on_packages_yml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = write_project(tmp_path / "acme", {"models/ok.sql": "select 1 as a\n"})
    verbs = dbt_verbs(monkeypatch, run=True)

    with dev_harness(project) as harness:
        failures = evaluator_failures(harness, project)

    message = "lists no dbt-labs/dbt_project_evaluator; add it at 1.4.1, "
    assert failures == [
        Failure(
            (project / "packages.yml").as_posix(),
            EVALUATOR_PACKAGE,
            message + "the version mb check runs",
        )
    ]
    assert "build" not in verbs


@pytest.mark.parametrize(
    ("installed", "locked", "deps_runs"),
    [
        (True, False, False),
        (False, True, True),
        (False, False, True),
        (True, True, False),
    ],
    ids=["no lock", "no packages", "neither", "both"],
)
def test_dbt_deps_runs_outside_a_project_only_when_packages_are_not_installed(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    installed: bool,
    locked: bool,
    deps_runs: bool,
) -> None:
    project = write_project(tmp_path / "acme", {"packages.yml": "packages: []\n"})
    if installed:
        (project / "dbt_packages").mkdir()
    if locked:
        (project / "package-lock.yml").write_text("packages: []\n")
    verbs = dbt_verbs(monkeypatch, run=False)

    # Outside a project no reviewed lock exists, so a missing one is not a reason
    # to resolve packages again and write a lock into the repository.
    with dev_harness(project):
        pass

    assert verbs == (["deps"] if deps_runs else [])


@pytest.mark.parametrize(("severity", "plain_rows"), [("error", True), ("warn", False)])
def test_contract_edges_and_empty_roots_leave_other_evaluator_rows_intact(
    tmp_path: Path, severity: str, plain_rows: bool
) -> None:
    rules: tuple[str, ...] = (
        "fct_staging_dependent_on_staging",
        "fct_root_models",
        "fct_other",
    )
    edges = (
        "select 'stg_acme__base' as parent, 'stg_acme__filler' as child "
        "from range(21) union all select 'stg_acme__filler', 'stg_acme__contract' "
        "union all select 'stg_acme__base', 'stg_acme__plain' from range(22)\n"
    )
    roots = (
        "select 'stg_acme__empty' as child from range(21) "
        "union all select 'stg_acme__base'\n"
    )
    if not plain_rows:
        rules = rules[:2]
        edges = (
            "select 'stg_acme__base' as parent, 'stg_acme__filler' as child "
            "union all select 'stg_acme__filler', 'stg_acme__contract'\n"
        )
        roots = "select 'stg_acme__empty' as child\n"
    evaluator = local_package(
        tmp_path / "evaluator",
        EVALUATOR_PACKAGE,
        {
            "macros/rows_are_findings.sql": EVALUATOR_FILES[
                "macros/rows_are_findings.sql"
            ],
            **{
                f"models/{rule}.sql": roots if rule == rules[1] else edges
                for rule in rules
            },
            "models/rules.yml": "models:\n"
            + "".join(
                f"  - name: {rule}\n    description: Finds disallowed models.\n"
                "    data_tests:\n      - rows_are_findings:\n"
                f"          config: {{severity: {severity}}}\n"
                for rule in rules
            ),
        },
    )
    project = write_project(
        tmp_path / "acme",
        {
            "packages.yml": requires_local(evaluator),
            "models/stg_acme__base.sql": "select 1 as id\n",
            "models/stg_acme__filler.sql": "select * from {{ ref('stg_acme__base') }}",
            "models/stg_acme__contract.sql": (
                "select * from {{ ref('stg_acme__filler') }}"
            ),
            "models/stg_acme__plain.sql": "select * from {{ ref('stg_acme__base') }}",
            "models/stg_acme__empty.sql": "select 1 as id where false\n",
            "models/staging.yml": "models:\n"
            + "".join(
                f"  - name: stg_acme__{name}\n"
                "    config: {meta: {staging_contract: true}}\n"
                for name in ("contract", "empty")
            ),
        },
    )
    with dev_harness(installed(project, evaluator)) as harness:
        failures = evaluator_failures(harness, project)

    if not plain_rows:
        assert failures == []
        return
    staging = [failure for failure in failures if failure.message.startswith(rules[0])]
    assert len(staging) == 20
    assert all("child=stg_acme__plain" in failure.message for failure in staging)
    assert [failure.message for failure in failures if failure.subject == rules[0]] == [
        "2 more rows than the 20 shown"
    ]
    assert [failure.message for failure in failures if failure.subject == rules[1]] == [
        f"{rules[1]}: Finds disallowed models. (child=stg_acme__base)"
    ]
    other = [failure for failure in failures if failure.message.startswith(rules[2])]
    assert len(other) == 20
    assert any("child=stg_acme__filler" in failure.message for failure in other)
    assert [failure.message for failure in failures if failure.subject == rules[2]] == [
        "24 more rows than the 20 shown"
    ]


@pytest.fixture(scope="module")
def naming_project(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """One project, its evaluator installed, that each naming style evaluates."""
    tmp_path = tmp_path_factory.mktemp("naming")
    rule = "fct_model_naming_conventions"
    evaluator = local_package(
        tmp_path / "evaluator",
        EVALUATOR_PACKAGE,
        {
            "macros/rows_are_findings.sql": EVALUATOR_FILES[
                "macros/rows_are_findings.sql"
            ],
            f"models/{rule}.sql": (
                "select 'orders' as resource_name from range(21) "
                "union all select 'wrong'\n"
            ),
            "models/rules.yml": f"models:\n  - name: {rule}\n"
            "    description: Finds wrong names.\n"
            "    data_tests: [rows_are_findings]\n",
        },
    )
    project = write_project(
        tmp_path / "acme",
        {
            "packages.yml": requires_local(evaluator),
            "models/marts/orders.sql": "select 1 as id\n",
            "models/shop/staging/wrong.sql": "select 1 as id\n",
        },
    )
    return installed(project, evaluator)


@pytest.mark.parametrize("style", ["default", "custom", "exception", "template"])
def test_evaluator_naming_filters_only_changed_layers_and_excepted_models(
    naming_project: Path, style: str
) -> None:
    project = naming_project
    conventions = (
        replace(
            DEFAULTS, model_prefixes={**DEFAULTS.model_prefixes, "marts": ("fact_",)}
        )
        if style in {"custom", "template"}
        else DEFAULTS
    )
    exceptions = Exceptions(
        (ExceptionRecord("models.prefixes", "Legacy", name="orders"),)
        if style == "exception"
        else ()
    )
    found = evaluator_findings(
        project,
        conventions=conventions,
        excepted_models=frozenset({"orders"}) if style == "exception" else frozenset(),
        exceptions=exceptions,
        default_style=frozenset({"models/marts/orders.sql"})
        if style == "template"
        else frozenset(),
    )
    if style in {"default", "template"}:
        assert len(found) == 21
        assert found[-1].message == "2 more rows than the 20 shown"
    else:
        assert [f.subject for f in found] == ["wrong"]
    assert exceptions.matched == set()
