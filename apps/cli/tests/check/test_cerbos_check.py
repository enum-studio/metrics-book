"""cerbos_compile: a project's access policies and their tests, in the pinned Cerbos."""

import csv
import re
import shutil
import subprocess
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml
from testkit.cerbos import Cerbos

from metrics_book import demo_app
from metrics_book.checks.cerbos import CERBOS_CONFIG, main
from metrics_book.checks.changes import all_files
from metrics_book.checks.registry import checks_for, invocations

DATASET_POLICY = "access/policies/dataset.yaml"
SUITE = "access/tests/default_roles_test.yaml"
CONFIG = CERBOS_CONFIG.as_posix()
ROOT = Path(__file__).resolve().parents[4]
ASSET_ACCESS = ROOT / "apps/cli/src/metrics_book/assets/project/access"
EXAMPLE_ACCESS = ROOT / "examples/ecommerce/access"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A new project, as mb init writes it, as the current directory."""
    testkit.project(tmp_path / "acme", "acme")
    monkeypatch.chdir(tmp_path / "acme")
    return tmp_path / "acme"


def check(capsys: pytest.CaptureFixture[str], *paths: str) -> tuple[int, str]:
    code = main(list(paths))
    return code, capsys.readouterr().out


def replace(path: Path, old: str, new: str) -> None:
    text = path.read_text()
    assert old in text
    path.write_text(text.replace(old, new, 1))


def test_policies_that_compile_and_pass_their_tests_pass_with_no_output(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert check(capsys, DATASET_POLICY, "access/assignments.yml") == (0, "")


def test_the_guest_policies_of_the_demo_pass_their_own_suite(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    files = [relative for relative in demo_app.FILES if relative.startswith("access/")]
    for relative in files:
        (project / relative).write_bytes(demo_app.demo_app_files()[relative])
    assert check(capsys, *files) == (0, "")

    # The suite says who holds nothing: opened to a person, it fails.
    policy = project / "access/policies/app_permission_guest.yaml"
    replace(policy, 'principal_kind == "anonymous"', 'principal_kind != ""')
    code, said = check(capsys, *files)
    assert code == 1
    assert (
        "person on edit_orders, hold: expected EFFECT_DENY, actual EFFECT_ALLOW" in said
    )


def test_shipped_policy_and_example_do_not_name_export_or_exporter() -> None:
    paths = (
        ASSET_ACCESS / "policies/dataset.yaml",
        ASSET_ACCESS / "tests/default_roles_test.yaml",
        ASSET_ACCESS / "tests/testdata/principals.yaml",
        EXAMPLE_ACCESS / "policies/dataset.yaml",
        EXAMPLE_ACCESS / "tests/default_roles_test.yaml",
        EXAMPLE_ACCESS / "tests/testdata/principals.yaml",
    )

    assert all(
        re.search(r"\bexport(?:er)?\b", path.read_text()) is None for path in paths
    )


def test_a_project_policy_with_legacy_export_names_still_passes_check(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / DATASET_POLICY).write_text(
        "apiVersion: api.cerbos.dev/v1\n"
        "resourcePolicy:\n"
        "  resource: dataset\n"
        "  version: default\n"
        "  rules:\n"
        "    - actions: [export]\n"
        "      effect: EFFECT_ALLOW\n"
        "      roles: [exporter]\n"
    )
    principals = project / "access/tests/testdata/principals.yaml"
    principals.write_text(
        principals.read_text()
        + "  exporter:\n    id: exporter\n    roles: [exporter]\n"
    )
    (project / SUITE).write_text(
        "name: LegacyPolicy\n"
        "tests:\n"
        "  - name: Existing export permission remains valid\n"
        "    input:\n"
        "      principals: [exporter]\n"
        "      resources: [open_dataset]\n"
        "      actions: [export]\n"
        "    expected:\n"
        "      - principals: [exporter]\n"
        "        resources: [open_dataset]\n"
        "        actions: { export: EFFECT_ALLOW }\n"
    )

    code, output = check(capsys, DATASET_POLICY, "access/assignments.yml")
    assert code == 0, output


def test_a_new_projects_check_of_every_file_runs_cerbos_compile_and_it_passes(
    project: Path,
) -> None:
    paths = all_files(project)
    [cerbos] = [c for c in checks_for(paths, all=True) if c.name == "cerbos_compile"]
    [invocation] = invocations(cerbos, paths)

    ran = subprocess.run(invocation.argv, capture_output=True, text=True, check=False)

    assert ran.returncode == 0, ran.stdout


def test_a_policy_that_does_not_compile_fails_with_cerbos_exit_3_and_its_lines(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    replace(project / DATASET_POLICY, "[dataset_readers]", "[nowhere]")

    code, out = check(capsys, DATASET_POLICY)

    assert code == 1
    assert out.startswith("access: the policies do not compile (cerbos exit 3)\n")
    assert "importDerivedRoles: [nowhere]" in out


def test_a_policy_test_that_fails_fails_with_cerbos_exit_4_and_its_lines(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    policy = project / DATASET_POLICY
    policy.write_text(
        policy.read_text() + "\n    - actions: [delete]\n"
        "      effect: EFFECT_ALLOW\n"
        "      roles: [viewer]\n"
    )

    code, out = check(capsys, SUITE)

    assert code == 1
    assert out.startswith("access: a policy test failed or errored (cerbos exit 4)\n")
    assert (
        "viewer on open_dataset, delete: expected EFFECT_DENY, actual EFFECT_ALLOW"
        in out
    )


def test_a_project_whose_suite_is_missing_fails_saying_so(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    tests = project / "access/tests"
    shutil.rmtree(tests)
    tests.mkdir()

    code, out = check(capsys, DATASET_POLICY)

    assert code == 1
    assert "Cerbos ran no policy test, so the suite is missing" in out


def test_a_suite_with_no_options_is_still_run_strict(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # Lenient, a `none` that errors is satisfied: with the type check replaced
    # by a `none` whose negation errors on a string, viewer would read the
    # dataset whose `restricted` is the string "false", which the suite expects
    # refused.
    readers = project / "access/policies/dataset_readers.yaml"
    replace(
        readers,
        "- expr: type(R.attr.restricted) == bool && R.attr.restricted == false",
        "- none: { of: [{ expr: '!R.attr.restricted == false' }] }",
    )

    assert check(capsys, SUITE) == (0, "")


POLICY = (
    "apiVersion: api.cerbos.dev/v1\n"
    "principalPolicy:\n  principal: nobody\n  version: default\n  rules:\n"
    "    - resource: report\n"
    "      actions: [{ action: view, effect: EFFECT_DENY }]\n"
)


@pytest.mark.parametrize(
    "name",
    ["patch.yaml", "patch.YAML", "patch.Yml", "patch.JSON", "patch", "x_TEST.yaml"],
)
def test_a_file_among_the_tests_that_is_no_lower_case_suite_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    # The image ships access/policies alone: a fix kept here would pass the
    # check while the image ships the hole. These compile and pass.
    (project / "access/tests" / name).write_text(POLICY)

    code, out = check(capsys, SUITE)

    assert code == 1
    assert out.startswith(f"access/tests/{name} is not a suite")
    assert "_test.yaml, _test.yml or _test.json" in out


def test_a_symlink_among_the_tests_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "elsewhere.yaml").write_text(POLICY)
    (project / "access/tests/patch_test.yaml").symlink_to(project / "elsewhere.yaml")

    code, out = check(capsys, SUITE)

    assert code == 1
    assert out.startswith("access/tests/patch_test.yaml is a symlink")


@pytest.mark.parametrize(
    ("old", "new", "named"),
    [
        (
            "    input:\n      principals: &everyone",
            "    skip: true\n    input:\n      principals: &everyone",
            "A dataset is read by",
        ),
        (
            "    input:\n",
            "    skip: true\n    input:\n",
            "Only the literal admin role manages access",
        ),
        ("name: Default", "skip: true\nname: Default", "the suite is skipped"),
    ],
)
def test_a_skipped_test_or_suite_fails_naming_it(
    project: Path, capsys: pytest.CaptureFixture[str], old: str, new: str, named: str
) -> None:
    replace(project / SUITE, old, new)

    code, out = check(capsys, SUITE)

    assert code == 1
    assert "Cerbos skipped policy tests" in out
    assert f"tests/default_roles_test.yaml: {named}" in out


CMD = "command: [server, --config=/config/config.yaml]"
OFF = "--set=engine.strictEvaluation=false"
OPEN = "--set=storage.disk.directory=/open"
SERVICES = "\nservices:\n"
INCLUDE = "\ninclude: [ops/x.yml]\n\nservices:\n"
PDP = "  pdp:\n    image: ghcr.io/cerbos/cerbos:0.58.0\n"
# Repairs use the running CLI today; mb upgrade is a Phase 10 command.

# What a project's compose.yml might carry that compose resolves differently from
# what mb check read: edits to compose.yml, and files the edits bring in.
COMPOSE_DRIFT = {
    "--set=": ([(CMD, f"command: [server, --config=/config/config.yaml, {OFF}]")], {}),
    "--set own arg": ([(CMD, "command: [server, --set, x=y]")], {}),
    "string command": ([(CMD, f"command: server {OFF}")], {}),
    "quoted string": ([(CMD, f"command: 'server \"{OFF}\"'")], {}),
    "entrypoint": (
        [(CMD, f"entrypoint: [/cerbos, server, {OFF}]\n    command: []")],
        {},
    ),
    "interpolated default": (
        [
            (
                CMD,
                'command: [server, "${MB_FLAGS:---set=engine.strictEvaluation=false}"]',
            )
        ],
        {},
    ),
    "CERBOS_CONFIG env": (
        [(CMD, "command: [server]\n    environment:\n      CERBOS_CONFIG: /x.yaml")],
        {},
    ),
    "extends": ([(CMD, "extends: { file: ./x.yml, service: cerbos }")], {}),
    "bind source": (
        [("source: ./.metrics_book/stack/cerbos/config.yaml", "source: ./x.yaml")],
        {},
    ),
    "include redefines cerbos": (
        [(SERVICES, INCLUDE)],
        {"ops/x.yml": f"services:\n  cerbos:\n    command: [server, {OPEN}]\n"},
    ),
    "include adds an entrypoint": (
        [(SERVICES, INCLUDE)],
        {"ops/x.yml": f"services:\n  cerbos:\n    entrypoint: [/cerbos, {OPEN}]\n"},
    ),
    "include adds the cerbos alias": (
        [(SERVICES, INCLUDE)],
        {"ops/x.yml": PDP + "    networks: { app: { aliases: [cerbos] } }\n"},
    ),
    "another service takes the cerbos alias": (
        [(SERVICES, SERVICES + PDP + "    networks: { app: { aliases: [cerbos] } }\n")],
        {},
    ),
    "api CERBOS_URL retargeted": (
        [
            ("CERBOS_URL: http://cerbos:3592", "CERBOS_URL: http://pdp:3592"),
            (SERVICES, SERVICES + PDP + "    networks: [app]\n"),
        ],
        {},
    ),
    "a top-level key": ([("\nservices:\n", "\nx-extra: 1\n\nservices:\n")], {}),
}


@pytest.mark.parametrize("drift", COMPOSE_DRIFT)
def test_a_compose_file_that_differs_from_the_one_mb_writes_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str], drift: str
) -> None:
    edits, files = COMPOSE_DRIFT[drift]
    for old, new in edits:
        replace(project / "compose.yml", old, new)
    for name, body in files.items():
        (project / name).parent.mkdir(exist_ok=True)
        (project / name).write_text(body)

    code, out = check(capsys, "compose.yml")

    assert code == 1
    assert out.startswith("compose.yml differs from what mb generates (")
    assert "project_compose" in out and "-I" in out
    assert "mb upgrade" not in out


def test_an_anfra_image_of_another_core_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """The api reads only its own core's anfra: a mix reports anfra as down."""
    compose = yaml.safe_load((project / "compose.yml").read_text())
    compose["x-base-images"]["anfra"] = (
        f"ghcr.io/holistics/anfra:0.26.0@sha256:{'0' * 64}"
    )
    (project / "compose.yml").write_text(yaml.safe_dump(compose))

    code, out = check(capsys, "compose.yml")

    assert code == 1
    assert "compose.yml differs from what mb generates (" in out
    assert "x-base-images" in out


def test_a_change_to_compose_that_parses_the_same_passes(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "compose.yml").write_text(
        (project / "compose.yml").read_text() + "\n# a note\n"
    )

    assert check(capsys, "compose.yml") == (0, "")


def test_a_compose_file_that_is_not_a_mapping_is_refused_with_a_sentence(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "compose.yml").write_text("- services\n")

    code, out = check(capsys, "compose.yml")

    assert code == 1
    assert out.startswith(
        "compose.yml differs from what mb generates (it is no mapping"
    )


CONFIG_DRIFT = {
    "false": ("strictEvaluation: true", "strictEvaluation: false"),
    "yes": ("strictEvaluation: true", "strictEvaluation: yes"),
    "on": ("strictEvaluation: true", "strictEvaluation: on"),
    "duplicate key": (
        "  strictEvaluation: true",
        "  strictEvaluation: false\n  strictEvaluation: true",
    ),
    "duplicate map": (
        "engine:\n  strictEvaluation: true",
        "engine:\n  strictEvaluation: false\nengine:\n  strictEvaluation: true",
    ),
    "comment": ("engine:", "# a note\nengine:"),
}


@pytest.mark.parametrize("drift", CONFIG_DRIFT)
def test_a_cerbos_config_that_differs_from_the_one_mb_writes_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str], drift: str
) -> None:
    replace(project / CONFIG, *CONFIG_DRIFT[drift])

    code, out = check(capsys, CONFIG)

    assert code == 1
    assert out.startswith(f"{CONFIG} differs from what mb generates")
    assert "shutil.copyfile" in out and "os.chmod" in out and "-I" in out
    assert "mb upgrade" not in out


@pytest.mark.parametrize(
    "name",
    [
        "compose.override.yml",
        "compose.override.yaml",
        "docker-compose.override.yml",
        "docker-compose.override.yaml",
        "compose.yaml",
        "docker-compose.yaml",
        "docker-compose.yml",
    ],
)
def test_a_compose_override_or_shadow_is_refused_whatever_it_names(
    project: Path, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    (project / name).write_text("services:\n  api:\n    tty: true\n")

    code, out = check(capsys, name)

    assert code == 1
    assert out.startswith(f"{name} is a compose file beside compose.yml")
    assert "remove this extra file" in out
    assert "mb upgrade" not in out


def track(project: Path, name: str, body: bytes) -> None:
    (project / name).write_bytes(body)
    subprocess.run(["git", "add", "-f", name], cwd=project, check=True)


@pytest.mark.parametrize("name", [".env", ".ENV", ".Env.Production", ".env.local"])
def test_a_tracked_dotenv_is_refused_whatever_it_contains(
    project: Path, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    track(project, name, b"")
    for body in [
        "COMPOSE_FILE=compose.yml:ops/x.yml\n",
        "# nothing here\n",
        "",
        'MB_NOTE="\n#" COMPOSE_FILE=compose.yml:ops/x.yml\n',
        'MB_NOTE="\x0b#" COMPOSE_FILE=compose.yml:ops/x.yml\n',
        'MB_NOTE="\x1c#" COMPOSE_FILE=compose.yml:ops/x.yml\n',
        'MB_NOTE="\x85#" COMPOSE_FILE=compose.yml:ops/x.yml\n',
        'MB_NOTE="\u2028#" COMPOSE_FILE=compose.yml:ops/x.yml\n',
        'MB_NOTE="\r#" COMPOSE_FILE=compose.yml:ops/x.yml\n',
    ]:
        (project / name).write_text(body)
        code, out = check(capsys, name)
        assert code == 1, repr(body)
        assert out.startswith(f"{name} is committed; a project never commits a .env")


def test_an_untracked_dotenv_passes(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / ".env").write_text("COMPOSE_FILE=compose.yml:ops/x.yml\n")

    assert check(capsys, ".env") == (0, "")


def test_a_tracked_dotenv_example_passes(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    track(project, ".env.example", b"MB_API_PORT=3000\n")

    assert check(capsys, ".env.example") == (0, "")


def test_a_dotenv_outside_a_git_work_tree_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    shutil.rmtree(project / ".git")
    (project / ".env").write_text("MB_API_PORT=3000\n")

    code, out = check(capsys, ".env")

    assert code == 1
    assert "not a git work tree" in out
    assert "a project never commits a .env" in out


@pytest.mark.parametrize(
    "name",
    [
        "testdata/open/dataset.yaml",
        "sub/testdata/dataset.yaml",
        ".open/dataset.yaml",
        "sub/.open/dataset.yml",
        ".hidden.yaml",
        "notes.txt",
        "extra.YAML",
        "README",
    ],
)
def test_a_file_under_policies_that_cerbos_would_not_compile_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    # The image ships all of access/policies, whatever Cerbos compiles.
    shipped = project / "access/policies" / name
    shipped.parent.mkdir(parents=True, exist_ok=True)
    shipped.write_text(POLICY)

    code, out = check(capsys, str(shipped.relative_to(project)))

    assert code == 1
    assert out.startswith(f"access/policies/{name} is not a policy file")


def test_a_symlink_under_policies_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "elsewhere.yaml").write_text(POLICY)
    (project / "access/policies/link.yaml").symlink_to(project / "elsewhere.yaml")

    code, out = check(capsys, DATASET_POLICY)

    assert code == 1
    assert out.startswith("access/policies/link.yaml is a symlink")


@pytest.mark.parametrize("name", ["compose.yml", ".env", CONFIG])
def test_a_symlinked_compose_dotenv_or_cerbos_config_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    target = project / "elsewhere"
    (project / name).rename(target) if (project / name).exists() else target.write_text(
        ""
    )
    (project / name).symlink_to(target)

    code, out = check(capsys, name)

    assert code == 1
    assert out.startswith(f"{name} is a symlink")


def test_a_tests_entry_that_is_no_mapping_is_refused_with_a_sentence(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    replace(project / SUITE, "\ntests:\n", "\ntests:\n  - 5\n")

    code, out = check(capsys, SUITE)

    assert code == 1
    assert f"{SUITE}: a tests entry is no mapping" in out


SUITE_OPTIONS = {
    "defaultPolicyVersion": "defaultPolicyVersion: v2",
    "globals": "globals: { under_test: true }",
    "lenientScopeSearch": "lenientScopeSearch: true",
    "strictEvaluation": "strictEvaluation: false",
}


@pytest.mark.parametrize("option", SUITE_OPTIONS)
@pytest.mark.parametrize("where", ["suite", "test"])
def test_a_suite_option_the_server_lacks_is_refused_naming_suite_and_option(
    project: Path, capsys: pytest.CaptureFixture[str], option: str, where: str
) -> None:
    line = SUITE_OPTIONS[option]
    if where == "suite":
        replace(project / SUITE, "name: Default", f"options:\n  {line}\nname: Default")
    else:
        replace(
            project / SUITE, "    input:\n", f"    options:\n      {line}\n    input:\n"
        )

    code, out = check(capsys, SUITE)

    assert code == 1
    assert f"{SUITE}: sets the option {option}" in out


def test_the_now_suite_option_is_allowed(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    replace(
        project / SUITE,
        "name: Default",
        'options:\n  now: "2026-01-01T00:00:00Z"\nname: Default',
    )

    assert check(capsys, SUITE) == (0, "")


def test_a_suite_that_repeats_a_key_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    replace(project / SUITE, "name: Default", "options: {}\noptions: {}\nname: Default")

    code, out = check(capsys, SUITE)

    assert code == 1
    assert f"{SUITE}: repeats the key options" in out


def test_a_project_path_with_a_comma_still_mounts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    testkit.project(tmp_path / "a,b", "acme")
    monkeypatch.chdir(tmp_path / "a,b")

    assert check(capsys, DATASET_POLICY) == (0, "")


def test_no_docker_is_a_failure_that_says_so(
    project: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(project / "no_docker_here"))

    code, out = check(capsys, DATASET_POLICY)

    assert code == 1
    assert out.startswith("docker is not installed")


def pin(project: Path, image: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin image in compose.yml, as a core that pinned it would have written."""
    compose = yaml.safe_load((project / "compose.yml").read_text())
    compose["x-base-images"]["cerbos"] = image
    (project / "compose.yml").write_text(yaml.safe_dump(compose))

    def pinned_compose(
        name: str,
        source: str = "compose.yml",
        *,
        syncs_enabled: bool = False,
        connection_actions_enabled: bool = False,
        notifications_enabled: bool = False,
    ) -> str:
        return (project / source).read_text()

    monkeypatch.setattr(
        "metrics_book.checks.cerbos.project_compose",
        pinned_compose,
    )


def test_the_image_is_the_one_the_projects_compose_file_pins(
    project: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    unpulled = f"ghcr.io/cerbos/cerbos:0.0.0@sha256:{'0' * 64}"
    pin(project, unpulled, monkeypatch)

    code, out = check(capsys, DATASET_POLICY)

    assert code == 1
    assert f"docker pull {unpulled}" in out


def test_an_image_pinned_without_a_digest_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    pin(project, "ghcr.io/cerbos/cerbos:0.58.0", monkeypatch)

    code, out = check(capsys, DATASET_POLICY)

    assert code == 1
    assert "x-base-images.cerbos is ghcr.io/cerbos/cerbos:0.58.0, which names no" in out


def test_an_access_folder_that_is_a_symlink_is_refused(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "access").rename(project.parent / "elsewhere")
    (project / "access").symlink_to(project.parent / "elsewhere")

    code, out = check(capsys, DATASET_POLICY)

    assert code == 1
    assert out.startswith("access is a symlink; mb check reads only what")


def test_it_runs_for_a_projects_access_cerbos_compose_and_stack_files(
    repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(repo_root)

    def selected(path: str) -> bool:
        return "cerbos_compile" in {c.name for c in checks_for([Path(path)], all=True)}

    assert selected(f"examples/ecommerce/{DATASET_POLICY}")
    assert selected("examples/ecommerce/access/assignments.yml")
    assert selected("examples/ecommerce/.metrics_book/stack/cerbos/config.yaml")
    assert selected("examples/ecommerce/compose.yml")
    assert selected("examples/ecommerce/.env")
    assert selected("examples/ecommerce/.ENV")
    assert selected("examples/ecommerce/compose.override.yml")
    assert not selected("examples/ecommerce/.metrics_book/stack/postgres/init/x.sh")
    assert selected("examples/ecommerce/stack.yml")
    for folder in ("alerts", "records", "actions"):
        assert selected(f"examples/ecommerce/{folder}/follow_up.yml")
    assert not selected("examples/ecommerce/semantic/datasets/sales.dataset.aml")
    # An access folder that is not a project's is just a folder.
    assert not selected("docs/access/policies/dataset.yaml")


def test_a_stack_file_with_a_key_twice_is_refused_naming_the_file(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    with (project / "stack.yml").open("a") as stack:
        stack.write("name: other\n")

    code, out = check(capsys, "compose.yml")

    assert code == 1
    assert out.startswith("stack.yml: line ")


def test_older_anfra_compose_is_refused_like_other_service_drift(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = project / "compose.yml"
    source = path.read_text()
    path.write_text(
        source.replace(
            "      - /run/anfra_credentials:size=1m,uid=1000,gid=1000,mode=0700\n", ""
        )
    )
    code, output = check(capsys, "compose.yml")
    assert code == 1
    assert "differs in services.anfra" in output
    assert "mb upgrade" not in output


@pytest.fixture(scope="module")
def compiler(
    testkit_cerbos: Cerbos, tmp_path_factory: pytest.TempPathFactory
) -> tuple[str, str, Path]:
    return (
        testkit_cerbos.container,
        testkit_cerbos.image,
        tmp_path_factory.mktemp("cerbos-work"),
    )


@pytest.fixture(autouse=True)
def borrow_compiler(
    compiler: tuple[str, str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    name, image, work = compiler
    real_run = subprocess.run

    def run(argv: Sequence[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        # Missing-image and subprocess-invocation tests retain their own Docker run.
        if (
            list(argv[:2]) == ["docker", "run"]
            and image in argv
            and argv[argv.index(image) + 1] == "compile"
        ):
            mount = next(part for part in argv if part.startswith("--mount="))
            fields = next(csv.reader([mount.removeprefix("--mount=")]))
            policies = next(
                part.removeprefix("source=")
                for part in fields
                if part.startswith("source=")
            )
            access = Path(policies).parent
            # Cerbos must not compile declarations beside policies and tests.
            for folder in ("policies", "tests"):
                destination = work / folder
                if destination.exists():
                    shutil.rmtree(destination)
                shutil.copytree(access / folder, destination)
            argv = [
                "docker",
                "exec",
                name,
                "/cerbos",
                *argv[argv.index(image) + 1 : -1],
                str(work),
            ]
        return real_run(argv, **kwargs)

    monkeypatch.setattr(subprocess, "run", run)


def test_follow_up_type_requires_the_alerts_writer_policy(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from metrics_book.project.writes import read_writes

    def write(root: Path, relative: str, document: dict[str, Any]) -> None:
        (root / relative).write_text(yaml.safe_dump(document))

    for folder, name in (("alerts", "net_sales_down"), ("records", "metric_follow_up")):
        (project / folder).mkdir(exist_ok=True)
        shutil.copyfile(
            ROOT / f"examples/ecommerce/{folder}/{name}.yml",
            project / folder / f"{name}.yml",
        )
    rule = next(
        item for item in read_writes(project, "alerts") if "follow_up" in item.document
    )
    record = next(
        item
        for item in read_writes(project, "records")
        if item.name == rule.document["follow_up"]["records"]
    )
    write(project, "records/other_follow_up.yml", record.document)
    document = {
        **rule.document,
        "follow_up": {"records": "other_follow_up", "assign": "owner"},
    }
    write(project, f"alerts/{rule.name}.yml", document)
    code, output = check(capsys, f"alerts/{rule.name}.yml")
    assert code == 1
    assert '"code": "alerts.follow_up_policy"' in output
    assert '"field": "follow_up.records"' in output
    assert '"value": "other_follow_up"' in output
    assert '"rule":' in output and '"suggestion":' in output


def test_a_channel_alert_passes_while_every_viewer_reads_its_dataset(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    project = testkit.project(tmp_path / "shop", "shop", template="ecommerce")
    monkeypatch.chdir(project)
    alert = project / "alerts/net_sales_down.yml"
    document = yaml.safe_load(alert.read_text())
    alert.write_text(yaml.safe_dump({**document, "notify": ["channel:leadership"]}))

    assert check(capsys, "alerts/net_sales_down.yml") == (0, "")

    domains = project / "access/domains.yml"
    declared = yaml.safe_load(domains.read_text())
    declared["domains"]["sales"]["restricted"] = True
    domains.write_text(yaml.safe_dump(declared))

    code, output = check(capsys, "alerts/net_sales_down.yml")
    assert code == 1
    assert '"code": "alerts.channel_closed"' in output
    assert '"value": "channel:leadership"' in output


def test_an_actions_own_policy_reaches_cerbos(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The example of `mb help actions`, in the subfolder an action's policy is in.
    text = (ROOT / "apps/cli/src/metrics_book/help_topics/actions.md").read_text()
    files = dict(re.findall(r"```yaml\n# (access/\S+)\n(.*?)```", text, re.DOTALL))
    assert len(files) == 2
    for path, body in files.items():
        (project / path).parent.mkdir(parents=True, exist_ok=True)
        (project / path).write_text(body)
    policy = "access/policies/actions/refund.yaml"
    assert check(capsys, policy) == (0, "")

    replace(project / policy, "<= 1000.0", "<= 2000.0")
    code, out = check(capsys, policy)

    assert code == 1
    assert "support_dk on too_large, submit: expected EFFECT_DENY" in out
