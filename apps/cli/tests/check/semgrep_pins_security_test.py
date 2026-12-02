import errno
import io
import json
import os
import re
import subprocess
import tarfile
from hashlib import sha256
from pathlib import Path

import httpx
import pytest
import yaml
from apps.cli.scripts.pin_semgrep_rules import (
    ABSENT_FRAMEWORKS,
    needs_framework,
    skipped_in_core,
)
from check_support import ContainerRunner
from cli_support import Repository

from metrics_book.checks import semgrep_rules, tools
from metrics_book.checks.registry import checks_for
from metrics_book.checks.semgrep_rules import PIN, prepare_rules
from metrics_book.checks.tools import ToolUnavailableError, resolve
from metrics_book.skills.upstream import GitHubUpstream

pytestmark = pytest.mark.usefixtures("isolated_home")

SCRIPTS = ("*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs")


def archive(cache: Path, member: str, link: bool) -> Path:
    with tarfile.open(cache / "source.tar.gz", "w:gz") as tar:
        content = b"rules: [{id: selected}, {id: omitted}]"
        info = tarfile.TarInfo(member)
        info.size = len(content)
        if link:
            info.type, info.linkname, info.size = tarfile.SYMTYPE, "test.yaml", 0
        tar.addfile(info, io.BytesIO(content))
    pin = cache / "pin.json"
    digest = sha256((cache / "source.tar.gz").read_bytes()).hexdigest()
    pin.write_text(
        json.dumps(
            dict(
                commit="a" * 40,
                sha256=digest,
                packs={"p/python": ["python.test.selected"]},
            )
        )
    )
    return pin


@pytest.mark.parametrize("kind", ["digest", "parent", "absolute", "symlink", "missing"])
def test_untrusted_archives_are_refused_before_writing_rules(
    tmp_path: Path, kind: str
) -> None:
    member = {"parent": "repo/../escape.yaml", "absolute": "/escape.yaml"}
    pin = archive(
        tmp_path, member.get(kind, "repo/python/test.yaml"), kind == "symlink"
    )
    data = json.loads(pin.read_text())
    if kind == "digest":
        data["sha256"] = "0" * 64
    if kind == "missing":
        data["packs"]["p/python"].append("python.missing.rule")
    pin.write_text(json.dumps(data))
    with pytest.raises(ToolUnavailableError) as refused:
        prepare_rules(pin, tmp_path)
    finding = json.loads(str(refused.value))
    expected = kind if kind in {"digest", "missing"} else "unsafe"
    assert finding["code"] == f"semgrep_rules_{expected}" and finding["suggestion"]
    if kind == "digest":
        assert (
            finding["value"]
            == sha256((tmp_path / "source.tar.gz").read_bytes()).hexdigest()
        )
        assert data["sha256"] in finding["rule"]
        assert str(tmp_path / "source.tar.gz") in finding["suggestion"]
    assert not list(tmp_path.glob("*.yml"))


def test_cache_filters_ids_and_rebuilds_edited_yaml(tmp_path: Path) -> None:
    pin = archive(tmp_path, "repo/python/test.yaml", False)
    selected = prepare_rules(pin, tmp_path)
    assert yaml.safe_load(selected.read_text())["rules"] == [
        {"id": "python.test.selected"}
    ]
    original = selected.stat().st_ino
    assert prepare_rules(pin, tmp_path).stat().st_ino == original
    (tmp_path / "alias").hardlink_to(selected)
    assert prepare_rules(pin, tmp_path).stat().st_ino != original
    selected.chmod(0o644)
    assert prepare_rules(pin, tmp_path).stat().st_mode & 0o777 == 0o600
    selected.write_text("rules: []")
    assert yaml.safe_load(prepare_rules(pin, tmp_path).read_text())["rules"]
    (tmp_path / "source.tar.gz").unlink()
    offline = GitHubUpstream(httpx.HTTPTransport(proxy="http://127.0.0.1:1", retries=0))
    with pytest.raises(
        ToolUnavailableError, match="semgrep_rules_unavailable"
    ) as refused:
        prepare_rules(pin, tmp_path, offline)
    assert "network once" in json.loads(str(refused.value))["suggestion"]


def test_cached_memberships_cannot_replace_each_other(tmp_path: Path) -> None:
    pin = archive(tmp_path, "repo/python/test.yaml", False)
    original = prepare_rules(pin, tmp_path)
    data = json.loads(pin.read_text())
    data["packs"]["p/python"].append("python.test.omitted")
    pin.write_text(json.dumps(data))
    expanded = prepare_rules(pin, tmp_path)
    assert original != expanded
    assert yaml.safe_load(original.read_text())["rules"] == [
        {"id": "python.test.selected"}
    ]
    assert len(yaml.safe_load(expanded.read_text())["rules"]) == 2


def registered_command(repository: Repository, name: str) -> list[str]:
    if name == "semgrep":
        (repository.root / ".semgrep").mkdir()
    check = next(
        check
        for check in checks_for([Path("unsafe.py")], all=True)
        if check.name == name
    )
    return resolve(check.argv, repository.root)


def configs_of(command: list[str]) -> list[str]:
    """Every config the scanner would load: all arguments after the image."""
    arguments = command[command.index("--workdir") + 3 :]
    found = []
    for index, argument in enumerate(arguments):
        if argument in {"--config", "-c"}:
            found.append(arguments[index + 1])
        elif argument.startswith("--config="):
            found.append(argument.removeprefix("--config="))
    return found


@pytest.mark.parametrize("name", ["semgrep", "semgrep_core_rules"])
def test_registration_configs_are_under_the_local_mount(
    repository: Repository, local_semgrep_cache: None, name: str
) -> None:
    command = registered_command(repository, name)
    configs = configs_of(command)
    assert configs and all(config.startswith("/mb/") for config in configs)


@pytest.mark.parametrize("name", ["semgrep", "semgrep_core_rules"])
def test_semgrep_uses_local_configs_without_network(
    run_container: ContainerRunner,
    repository: Repository,
    local_semgrep_cache: None,
    name: str,
) -> None:
    repository.write("apps/unsafe.ts", 'fetch("https://example.com");\n')
    repository.write("unsafe.py", 'import os\nos.chmod("sample", 0o777)\n')
    command = registered_command(repository, name)
    assert command[command.index("--network") + 1] == "none"
    configs = configs_of(command)
    assert configs == ["/mb/semgrep.yml"]
    assert "--no-rewrite-rule-ids" in command
    assert all(
        any(arg.endswith(f":{config}:ro") for arg in command) for config in configs
    )
    assert not any(
        token in arg
        for arg in command[command.index("--workdir") + 3 :]
        for token in ("p/", "r/", "semgrep.dev", "http")
    )
    assert command[command.index("--metrics") + 1] == "off"
    result = run_container(repository, command)
    assert result.stdout, result.stderr
    report = json.loads(result.stdout)
    assert "fixpoint_timeouts" in report["time"]
    assert report["errors"] == []
    assert {(hit["check_id"], hit["path"]) for hit in report["results"]} == {
        ("mb.semgrep.no-fetch-outside-guarded-fetcher", "apps/unsafe.ts"),
        (
            "python.lang.security.audit.insecure-file-permissions.insecure-file-permissions",
            "unsafe.py",
        ),
    }


@pytest.mark.parametrize(
    "kind", ["two_files", "one_file", "two_roots", "no_rules", "integer_id"]
)
def test_rule_shapes_and_duplicates_are_refused(tmp_path: Path, kind: str) -> None:
    pin = archive(tmp_path, "repo/python/test.yaml", False)
    content = (
        b"rules: [{id: selected}, {id: selected}]"
        if kind == "one_file"
        else b"rules: [{id: selected}]"
    )
    if kind == "no_rules":
        content = b"other: []"
    if kind == "integer_id":
        content = b"rules: [{id: 5}]"
    files = {"repo/python/test.yaml": content}
    if kind in {"two_files", "two_roots"}:
        files[
            "repo/python/test.yml" if kind == "two_files" else "other/python/test.yml"
        ] = content
    with tarfile.open(tmp_path / "source.tar.gz", "w:gz") as tar:
        for name, value in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(value)
            tar.addfile(info, io.BytesIO(value))
    data = json.loads(pin.read_text())
    data["sha256"] = sha256((tmp_path / "source.tar.gz").read_bytes()).hexdigest()
    pin.write_text(json.dumps(data))
    code = "duplicate" if kind in {"two_files", "one_file"} else "unsafe"
    with pytest.raises(ToolUnavailableError, match=f"semgrep_rules_{code}"):
        prepare_rules(pin, tmp_path)
    assert not list(tmp_path.glob("rules*.yml"))


@pytest.mark.parametrize("parent", [False, True])
def test_group_writable_cache_is_refused(tmp_path: Path, parent: bool) -> None:
    cache = tmp_path / "cache"
    cache.mkdir()
    pin = archive(cache, "repo/python/test.yaml", False)
    folder = tmp_path if parent else cache
    folder.chmod(0o770)
    with pytest.raises(ToolUnavailableError, match="semgrep_rules_unsafe") as refused:
        prepare_rules(pin, cache)
    assert json.loads(str(refused.value))["suggestion"] == f"chmod go-w {folder}"


def test_rendered_rules_do_not_inherit_shared_writes(tmp_path: Path) -> None:
    pin = archive(tmp_path, "repo/python/test.yaml", False)
    previous = os.umask(0o002)
    try:
        selected = prepare_rules(pin, tmp_path)
    finally:
        os.umask(previous)
    assert selected.stat().st_mode & 0o022 == 0


def test_tampered_download_is_never_published(tmp_path: Path) -> None:
    class TamperedUpstream(GitHubUpstream):
        def download(self, repo: str, sha: str, destination: Path) -> None:
            destination.write_bytes(b"tampered")

    pin = archive(tmp_path, "repo/python/test.yaml", False)
    (tmp_path / "source.tar.gz").unlink()
    with pytest.raises(ToolUnavailableError, match="semgrep_rules_digest") as refused:
        prepare_rules(pin, tmp_path, TamperedUpstream())
    suggestion = json.loads(str(refused.value))["suggestion"]
    assert "codeload.github.com" in suggestion and "Delete" not in suggestion
    assert sorted(path.name for path in tmp_path.iterdir()) == ["pin.json"]


class CopyUpstream(GitHubUpstream):
    def __init__(self, source: Path) -> None:
        self.source = source

    def download(self, repo: str, sha: str, destination: Path) -> None:
        destination.write_bytes(self.source.read_bytes())


def test_first_run_creates_private_folders_under_a_group_writable_umask(
    tmp_path: Path,
) -> None:
    build = tmp_path / "build"
    build.mkdir()
    pin = archive(build, "repo/python/test.yaml", False)
    previous = os.umask(0o002)
    try:
        selected = prepare_rules(pin, upstream=CopyUpstream(build / "source.tar.gz"))
    finally:
        os.umask(previous)
    created = [selected.parent, *selected.parent.parents]
    created = created[: created.index(tmp_path)]
    assert len(created) == 4
    assert {path.stat().st_mode & 0o777 for path in created} == {0o700}


def test_cache_outside_home_creates_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    outside = tmp_path / "outside" / "cache"
    pin = archive(tmp_path, "repo/python/test.yaml", False)
    with pytest.raises(ToolUnavailableError, match="semgrep_rules_unsafe"):
        prepare_rules(pin, outside)
    assert not outside.exists()


def test_file_system_errors_are_not_reported_as_network_errors(
    tmp_path: Path,
) -> None:
    cache = tmp_path / "cache"
    cache.mkdir()
    pin = archive(cache, "repo/python/test.yaml", False)
    cache.chmod(0o500)
    try:
        with pytest.raises(ToolUnavailableError) as refused:
            prepare_rules(pin, cache)
    finally:
        cache.chmod(0o700)
    finding = json.loads(str(refused.value))
    assert finding["code"] == "semgrep_rules_filesystem"
    assert str(cache) in finding["suggestion"]


def test_home_that_is_a_repository_still_gets_a_cache(tmp_path: Path) -> None:
    (tmp_path / ".git").mkdir()
    pin = archive(tmp_path, "repo/python/test.yaml", False)
    assert prepare_rules(pin, tmp_path).exists()


def test_home_behind_a_symlinked_parent_still_gets_a_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = tmp_path / "real"
    (real / "user").mkdir(parents=True)
    (tmp_path / "linked").symlink_to(real)
    home = tmp_path / "linked" / "user"
    monkeypatch.setenv("HOME", str(home))
    pin = archive(home, "repo/python/test.yaml", False)
    assert prepare_rules(pin, home).exists()


def test_symlink_below_home_is_still_refused(tmp_path: Path) -> None:
    (tmp_path / "elsewhere").mkdir()
    (tmp_path / "cache").symlink_to(tmp_path / "elsewhere")
    pin = archive(tmp_path, "repo/python/test.yaml", False)
    with pytest.raises(ToolUnavailableError, match="semgrep_rules_unsafe"):
        prepare_rules(pin, tmp_path / "cache" / "inner")


def test_full_disk_while_creating_folders_is_a_filesystem_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    build = tmp_path / "build"
    build.mkdir()
    pin = archive(build, "repo/python/test.yaml", False)

    def full(*_: object, **__: object) -> None:
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(os, "mkdir", full)
    with pytest.raises(ToolUnavailableError) as refused:
        prepare_rules(
            pin, tmp_path / "new" / "cache", CopyUpstream(build / "source.tar.gz")
        )
    assert json.loads(str(refused.value))["code"] == "semgrep_rules_filesystem"


@pytest.mark.network
def test_cold_cache_requires_codeload_network(
    run_container: ContainerRunner, repository: Repository
) -> None:
    selected = prepare_rules()
    offline = GitHubUpstream(httpx.HTTPTransport(proxy="http://127.0.0.1:1", retries=0))
    assert selected.is_file() and prepare_rules(upstream=offline) == selected
    repository.write("unsafe.py", 'import os\nos.chmod("sample", 0o777)\n')
    result = run_container(
        repository, registered_command(repository, "semgrep_core_rules")
    )
    assert result.stdout, result.stderr
    report = json.loads(result.stdout)
    assert report["errors"] == []
    assert [(hit["check_id"], hit["path"]) for hit in report["results"]] == [
        (
            "python.lang.security.audit.insecure-file-permissions.insecure-file-permissions",
            "unsafe.py",
        )
    ]


def test_only_the_core_scan_skips_the_rules_the_pin_lists(tmp_path: Path) -> None:
    pin = archive(tmp_path, "repo/python/test.yaml", False)
    data = json.loads(pin.read_text())
    data["packs"]["p/python"].append("python.test.omitted")
    data["skipped_in_core"] = ["python.test.omitted"]
    pin.write_text(json.dumps(data))

    def ids(in_core: bool) -> list[str]:
        rules = prepare_rules(pin, tmp_path, in_core=in_core).read_text()
        return [rule["id"] for rule in yaml.safe_load(rules)["rules"]]

    assert ids(False) == ["python.test.selected", "python.test.omitted"]
    assert ids(True) == ["python.test.selected"]


@pytest.mark.parametrize("core", [False, True])
def test_a_project_scan_never_skips_rules(
    repository: Repository, monkeypatch: pytest.MonkeyPatch, core: bool
) -> None:
    asked = []

    def recorded(*_: object, in_core: bool = False, **__: object) -> Path:
        asked.append(in_core)
        return repository.root / "rules.yml"

    monkeypatch.setattr(semgrep_rules, "prepare_rules", recorded)
    if core:
        monkeypatch.setattr(tools, "is_trusted_core", lambda root: True)
    registered_command(repository, "semgrep_core_rules")
    assert asked == [core]


def test_the_pin_skips_only_rules_of_frameworks_the_core_never_uses() -> None:
    locked = json.loads(PIN.read_text())
    skipped = locked["skipped_in_core"]
    assert skipped == sorted(set(skipped))
    assert set(skipped) <= set().union(*locked["packs"].values())
    assert all(rule.startswith(tuple(ABSENT_FRAMEWORKS)) for rule in skipped)


@pytest.mark.parametrize("framework", sorted(ABSENT_FRAMEWORKS))
def test_no_core_code_names_a_framework_whose_rules_are_skipped(
    repo_root: Path, framework: str
) -> None:
    # The day a skipped framework arrives, its rules must come back to the scan.
    language = ("*.py",) if framework.startswith("python.") else SCRIPTS
    found = subprocess.run(
        [
            "git",
            "grep",
            "-P",
            "-n",
            ABSENT_FRAMEWORKS[framework],
            "--",
            *language,
            ":!apps/cli/scripts/pin_semgrep_rules.py",
            ":!apps/cli/tests/check/semgrep_pins_security_test.py",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert found.returncode == 1, found.stdout or found.stderr


@pytest.mark.network
def test_the_skip_list_is_what_the_pinned_rules_say() -> None:
    locked = json.loads(PIN.read_text())
    archive = prepare_rules().parent / "source.tar.gz"
    wanted = set().union(*locked["packs"].values())
    assert skipped_in_core(archive.read_bytes(), wanted) == locked["skipped_in_core"]


@pytest.mark.parametrize(
    ("rule", "needed"),
    [
        ({"pattern": "flask.Flask(...)"}, True),
        ({"pattern-either": [{"pattern": "flask.g"}, {"pattern": "$X.run()"}]}, False),
        (
            {
                "patterns": [
                    {"pattern-inside": "import flask\n..."},
                    {"pattern": "$F()"},
                ]
            },
            True,
        ),
        ({"patterns": [{"pattern-not": "flask.x"}, {"pattern": "$F()"}]}, False),
        ({"metavariable-regex": {"regex": "^(flask|app)$"}}, False),
        ({"metavariable-regex": {"regex": "^(?!flask).*"}}, False),
        ({"pattern-regex": "(?<!flask\\.)debug"}, False),
        ({"pattern-regex": "flask\\.run"}, True),
        ({"pattern-regex": "(flask\\.)?run"}, False),
        ({"pattern-regex": "(?i)flask"}, False),
        ({"metavariable-regex": {"regex": "^flask[a-z_]*"}}, False),
        ({"pattern": '"=~/(flask|SECRET)_KEY/"'}, False),
        ({"pattern": 'flask.run("=~/(a|b)/")'}, True),
        (
            {
                "mode": "taint",
                "pattern-sources": [{"pattern": "request.args"}],
                "pattern-sinks": [{"pattern": "subprocess.run(...)"}],
            },
            False,
        ),
        (
            {
                "mode": "taint",
                "pattern-sources": [{"pattern": "flask.request.args"}],
                "pattern-sinks": [{"pattern": "subprocess.run(...)"}],
            },
            True,
        ),
    ],
)
def test_a_rule_matching_code_by_shape_is_never_skipped(
    rule: dict[str, object], needed: bool
) -> None:
    flask = re.compile(ABSENT_FRAMEWORKS["python.flask."])
    assert needs_framework(rule, flask) is needed


@pytest.mark.parametrize(
    "line",
    ["from Crypto import Cipher", "from Cryptodome import Hash", "import Crypto"],
)
def test_every_pycryptodome_import_names_its_module(line: str) -> None:
    assert re.search(ABSENT_FRAMEWORKS["python.pycryptodome."], line)


def test_express_is_named_only_as_a_word() -> None:
    express = re.compile(ABSENT_FRAMEWORKS["javascript.express."])
    assert not needs_framework({"pattern": "expression($X)"}, express)
    assert needs_framework({"pattern": "require('express')"}, express)
