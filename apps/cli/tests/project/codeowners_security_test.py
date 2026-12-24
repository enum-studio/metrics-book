"""B8 ownership checks use real files and immutable Git trees."""

import hashlib
import os
import subprocess
import sys
from itertools import product
from pathlib import Path

import pytest
from project_support import write

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.project.codeowners import (
    CODEOWNERS_PATHS,
    REVIEW_PATHS,
    WHEN_PRESENT,
    Ownership,
    compare_ownership,
    parse_ownership,
    read_ownership,
)

OWNERS = frozenset({"@example/data", "@data-owner"})


@pytest.fixture(autouse=True)
def repository(tmp_path: Path) -> None:
    git(tmp_path, "init", "-q")
    git(tmp_path, "config", "user.name", "Test")
    git(tmp_path, "config", "user.email", "test@example.com")


def git(root: Path, *arguments: str) -> str:
    return subprocess.check_output(
        ["git", "-C", str(root), *arguments], text=True
    ).strip()


def commit(root: Path) -> str:
    git(root, "add", ".")
    git(root, "commit", "-qm", "Test")
    return git(root, "rev-parse", "HEAD")


def committed(root: Path, source: str, location: str = "CODEOWNERS") -> Ownership:
    write(root, location, source)
    commit(root)
    return read_ownership(root)


def test_patterns_and_later_overrides(tmp_path: Path) -> None:
    source = """* @data-owner
/access/ @example/data
jobs/ @example/data
/semantic/** @example/data
/transform/models/?.sql @example/data @data-owner # comment
/docs/* @example/data
/apps/github
*.PY @example/data
"""
    result = committed(tmp_path, source)
    assert result.effective_file == "CODEOWNERS"
    assert result.ownership_digest == hashlib.sha256(source.encode()).hexdigest()
    for path, owners in {
        "access/future/nested.yml": ("@example/data",),
        "nested/jobs/future.py": ("@example/data",),
        "semantic/new/nested.aml": ("@example/data",),
        "transform/models/a.sql": ("@example/data", "@data-owner"),
        "transform/models/ab.sql": ("@data-owner",),
        "docs/a.md": ("@example/data",),
        "docs/nested/a.md": ("@data-owner",),
        "apps/github/new.py": (),
        "nested/a.py": ("@data-owner",),
        "nested/a.PY": ("@example/data",),
    }.items():
        assert result.owners_for(path) == owners


@pytest.mark.parametrize("location", CODEOWNERS_PATHS)
def test_first_existing_and_future_coverage(tmp_path: Path, location: str) -> None:
    write(tmp_path, location, "* @example/data\n")
    revision = commit(tmp_path)
    result = read_ownership(tmp_path, revision=revision)
    result.require_data_owners(OWNERS)
    assert result.effective_file == location
    # The exact list, so a path that drops out of review fails here by name.
    assert REVIEW_PATHS == (
        "syncs.yml",
        "secrets.yml",
        "stack.yml",
        "shell.yml",
        "styles.css",
        "access/",
        "transform/",
        "semantic/",
        "jobs/",
        "pipelines/",
        "pages/",
        "layouts/",
        "blocks/",
        "shell/",
        "actions/",
        "records/",
        "connections/",
        "apps/",
        "handlers/",
        "alerts/",
        "goals/",
        ".github/CODEOWNERS",
        "CODEOWNERS",
        "docs/CODEOWNERS",
    )
    for path in REVIEW_PATHS:
        assert result.owners_for(
            path + "future/nested.py" if path.endswith("/") else path
        ) == ("@example/data",)
    for lower in CODEOWNERS_PATHS[CODEOWNERS_PATHS.index(location) + 1 :]:
        write(tmp_path, lower, "!unsupported @intruder\n")
    if location != CODEOWNERS_PATHS[-1]:
        commit(tmp_path)
        assert read_ownership(tmp_path).effective_file == location
        assert read_ownership(tmp_path).rules == result.rules
    assert read_ownership(tmp_path, revision=revision) == result


@pytest.mark.parametrize(
    "kind,path,owners,source,code,line,value",
    [
        *(
            ("coverage", path, owners, "", codes.CODEOWNERS_COVERAGE, 2, None)
            for path in sorted(set(REVIEW_PATHS) | {"stack.yml"})
            for owners in ("", "@intruder", "@example/data @intruder")
        ),
        ("syntax", "", "", "* @data#note", codes.CODEOWNERS_SYNTAX, 1, "* @data#note"),
        (
            "syntax",
            "",
            "",
            "* @data #note\n/foo#bar @data",
            codes.CODEOWNERS_SYNTAX,
            2,
            "/foo#bar @data",
        ),
        (
            "encoding",
            "",
            "",
            "\ufeff* @data",
            codes.CODEOWNERS_ENCODING,
            1,
            "UTF-8 BOM",
        ),
        ("owner", "", "", "* invalid", codes.CODEOWNERS_OWNER, 1, "invalid"),
        ("pattern", "", "", "!jobs/ @data", codes.CODEOWNERS_PATTERN, 1, "!jobs/"),
        (
            "pattern",
            "",
            "",
            "a*a*a*a*a*a*a*a*b @example/data",
            codes.CODEOWNERS_PATTERN,
            1,
            "a*a*a*a*a*a*a*a*b",
        ),
        (
            "pattern",
            "",
            "",
            "**/**/**/jobs/ @example/data",
            codes.CODEOWNERS_PATTERN,
            1,
            "**/**/**/jobs/",
        ),
        ("claim", "", "", "/ @example/data", codes.CODEOWNERS_PATTERN, 1, "/"),
        (
            "claim",
            "",
            "",
            "//jobs/ @example/data",
            codes.CODEOWNERS_PATTERN,
            1,
            "//jobs/",
        ),
        ("claim", "", "", "/// @example/data", codes.CODEOWNERS_PATTERN, 1, "///"),
        (
            "claim",
            "",
            "",
            "jobs/\v* @example/data",
            codes.CODEOWNERS_SYNTAX,
            1,
            "jobs/\v* @example/data",
        ),
        (
            "claim",
            "",
            "",
            "jobs/\u2028* @example/data",
            codes.CODEOWNERS_SYNTAX,
            1,
            "jobs/\u2028* @example/data",
        ),
        (
            "claim",
            "",
            "",
            "jobs/\r* @example/data",
            codes.CODEOWNERS_SYNTAX,
            1,
            "jobs/\r* @example/data",
        ),
        ("link", ".github", "", "", codes.CODEOWNERS_UNSAFE, 0, None),
        ("link", ".github/CODEOWNERS", "", "", codes.CODEOWNERS_UNSAFE, 0, None),
    ],
)
def test_invalid_overrides_refuse(
    tmp_path: Path,
    kind: str,
    path: str,
    owners: str,
    source: str,
    code: str,
    line: int,
    value: str | None,
) -> None:
    with pytest.raises(RefusalError) as caught:
        if kind == "coverage":
            pattern = path + "future/deep.py" if path.endswith("/") else path
            if path in WHEN_PRESENT:
                write(tmp_path, held_in(path), "")
            result = committed(tmp_path, f"* @example/data\n/{pattern} {owners}\n")
            result.require_data_owners(OWNERS)
        elif kind == "link":
            write(tmp_path, "CODEOWNERS", "* @example/data\n")
            link = tmp_path / path
            link.parent.mkdir(parents=True, exist_ok=True)
            link.symlink_to("outside")
            commit(tmp_path)
            read_ownership(tmp_path)
        elif kind == "claim":
            result = committed(tmp_path, source)
            result.require_data_owners(OWNERS, ("jobs/",))
        else:
            committed(tmp_path, source)
    refusal = caught.value.refusals[0]
    assert refusal.code == code
    if kind == "coverage":
        assert refusal.field == f"CODEOWNERS:{line}"
        assert refusal.suggestion == f"Add /{path} @<owner> as the last line"
    elif kind in ("syntax", "encoding", "owner", "pattern", "claim"):
        assert refusal.field == f"CODEOWNERS:{line}"
        assert refusal.value == value
        assert refusal.rule and refusal.suggestion


@pytest.mark.parametrize(
    "line",
    [
        "!jobs/ @example/data",
        "[ab] @example/data",
        r"\#foo @example/data",
        "foo/**bar @example/data",
        "* invalid",
        "* @bad!",
        "* @org/team/extra",
        "* user@example.com",
    ],
)
def test_invalid_higher_priority_never_falls_back(tmp_path: Path, line: str) -> None:
    write(tmp_path, "CODEOWNERS", "* @example/data\n")
    with pytest.raises(RefusalError):
        committed(tmp_path, line, ".github/CODEOWNERS")


def test_missing_empty_and_incomplete_coverage(tmp_path: Path) -> None:
    write(tmp_path, "README.md", "test")
    commit(tmp_path)
    with pytest.raises(RefusalError):
        read_ownership(tmp_path)
    for source in (
        "",
        "# only a comment",
        "/jobs/* @example/data\n",
        "/jobs/existing.py @example/data\n",
    ):
        with pytest.raises(RefusalError):
            committed(tmp_path, source).require_data_owners(OWNERS, ("jobs/",))
    write(
        tmp_path, "CODEOWNERS", "* @example/data\n/jobs/private\n/jobs/ @data-owner\n"
    )
    commit(tmp_path)
    read_ownership(tmp_path).require_data_owners(OWNERS)


@pytest.mark.parametrize("change", ["create", "remove", "rename", "override"])
def test_compare_keeps_base_owners_and_refs(tmp_path: Path, change: str) -> None:
    write(tmp_path, "CODEOWNERS", "* @example/data\n")
    base = commit(tmp_path)
    if change == "create":
        write(tmp_path, ".github/CODEOWNERS", "* @data-owner\n")
    elif change == "rename":
        (tmp_path / "docs").mkdir()
        (tmp_path / "CODEOWNERS").rename(tmp_path / "docs/CODEOWNERS")
    elif change == "remove":
        (tmp_path / "CODEOWNERS").unlink()
    else:
        write(tmp_path, "CODEOWNERS", "* @data-owner\n/jobs/new.py @intruder\n")
    proposed = commit(tmp_path)
    before = git(tmp_path, "show-ref", "--head")
    if change in ("remove", "override"):
        with pytest.raises(RefusalError):
            compare_ownership(tmp_path, base, proposed, OWNERS)
    else:
        result = compare_ownership(tmp_path, base, proposed, OWNERS)
        base_result, proposed_result = result
        assert base_result.revision == base
        assert proposed_result.revision == proposed
        assert base_result.effective_file == "CODEOWNERS"
        assert base_result.owners_for("syncs.yml") == ("@example/data",)
    assert git(tmp_path, "show-ref", "--head") == before
    assert git(tmp_path, "status", "--porcelain") == ""


def test_first_enablement_cannot_bootstrap_its_own_gate(tmp_path: Path) -> None:
    write(tmp_path, "README.md", "test")
    base = commit(tmp_path)
    write(tmp_path, "CODEOWNERS", "* @example/data\n")
    proposed = commit(tmp_path)
    with pytest.raises(RefusalError):
        compare_ownership(tmp_path, base, proposed, OWNERS)


def test_git_links_invalid_refs_and_unsupported_host(tmp_path: Path) -> None:
    write(tmp_path, "CODEOWNERS", "* @example/data\n")
    (tmp_path / "jobs").symlink_to("outside", target_is_directory=True)
    revision = commit(tmp_path)
    with pytest.raises(RefusalError):
        read_ownership(tmp_path, revision=revision).require_data_owners(OWNERS)
    with pytest.raises(RefusalError):
        read_ownership(tmp_path).owners_for("jobs/future.py")
    for revision in ("missing", "--all"):
        with pytest.raises(RefusalError) as caught:
            read_ownership(tmp_path, revision=revision)
        assert caught.value.refusals[0].field == "revision"
        if revision == "missing":
            message = caught.value.refusals[0].value
            assert isinstance(message, str) and 0 < len(message) <= 160
    with pytest.raises(RefusalError) as caught:
        read_ownership(tmp_path, host="gitlab")
    assert caught.value.refusals[0].field == "host"


def test_replacement_commit_cannot_change_ownership_at_a_sha(tmp_path: Path) -> None:
    write(tmp_path, "CODEOWNERS", "* @intruder\n")
    original = commit(tmp_path)
    write(tmp_path, "CODEOWNERS", "* @example/data\n")
    replacement = commit(tmp_path)
    git(tmp_path, "replace", original, replacement)
    result = read_ownership(tmp_path, revision=original)
    assert result.revision == original
    assert result.owners_for("syncs.yml") == ("@intruder",)
    with pytest.raises(RefusalError):
        result.require_data_owners(OWNERS)
    (tmp_path / "nested").mkdir()
    with pytest.raises(RefusalError):
        read_ownership(tmp_path / "nested", revision=replacement)


@pytest.mark.parametrize(
    "content",
    [b"\xff", b"* @data\n\xff", b"* @example/data\n" + b"#" * 3_000_000],
    ids=["encoding", "encoding-line-2", "oversize"],
)
def test_unusable_priority_file_refuses(tmp_path: Path, content: bytes) -> None:
    write(tmp_path, "CODEOWNERS", "* @example/data\n")
    write(tmp_path, ".github/CODEOWNERS", "").write_bytes(content)
    revision = commit(tmp_path)
    with pytest.raises(RefusalError) as caught:
        read_ownership(tmp_path, revision=revision)
    if b"\xff" in content:
        line = content[: content.index(b"\xff")].count(b"\n") + 1
        assert caught.value.refusals[0].field == f".github/CODEOWNERS:{line}"


def test_missing_promisor_blob_never_starts_a_fetch(tmp_path: Path) -> None:
    write(tmp_path, "CODEOWNERS", "* @example/data\n")
    revision = commit(tmp_path)
    identifier = git(tmp_path, "rev-parse", "HEAD:CODEOWNERS")
    (tmp_path / ".git/objects" / identifier[:2] / identifier[2:]).unlink()
    marker = tmp_path / "fetch-started"
    helper = write(tmp_path, "upload-pack", f"#!/bin/sh\ntouch '{marker}'\nexit 1\n")
    helper.chmod(0o700)
    for key, value in {
        "remote.origin.url": str(tmp_path),
        "remote.origin.promisor": "true",
        "remote.origin.uploadpack": str(helper),
        "extensions.partialClone": "origin",
    }.items():
        git(tmp_path, "config", key, value)
    with pytest.raises(RefusalError):
        read_ownership(tmp_path, revision=revision)
    assert not marker.exists()


@pytest.mark.parametrize("change", ["remove", "rename"])
def test_lower_file_cannot_replace_the_protected_gate(
    tmp_path: Path, change: str
) -> None:
    write(tmp_path, ".github/CODEOWNERS", "* @example/data\n")
    write(tmp_path, "CODEOWNERS", "* @intruder\n")
    base = commit(tmp_path)
    high = tmp_path / ".github/CODEOWNERS"
    if change == "remove":
        high.unlink()
    else:
        high.rename(write(tmp_path, "docs/CODEOWNERS", ""))
    proposed = commit(tmp_path)
    with pytest.raises(RefusalError):
        compare_ownership(tmp_path, base, proposed, OWNERS)


def test_inherited_git_settings_cannot_redirect_the_checkout(tmp_path: Path) -> None:
    for name, owner in (("project", "@intruder"), ("elsewhere", "@example/data")):
        root = tmp_path / name
        root.mkdir()
        git(root, "init", "-q")
        git(root, "config", "user.name", "Test")
        git(root, "config", "user.email", "test@example.com")
        write(root, "CODEOWNERS", f"* {owner}\n")
        commit(root)
    program = (
        "import sys; from pathlib import Path; "
        "from metrics_book.project.codeowners import read_ownership; "
        "result = read_ownership(Path(sys.argv[1]), revision='HEAD'); "
        "print(result.owners_for('syncs.yml')[0])"
    )
    settings = os.environ.copy()
    settings.update(
        GIT_DIR=str(tmp_path / "elsewhere/.git"),
        GIT_WORK_TREE=str(tmp_path / "project"),
    )
    output = subprocess.check_output(
        [sys.executable, "-c", program, str(tmp_path / "project")],
        text=True,
        env=settings,
    )
    assert output.strip() == "@intruder"


@pytest.mark.parametrize(
    "name", ["codeowners", ".github/codeowners", "docs/codeowners"]
)
def test_head_requires_exact_codeowners_filename(tmp_path: Path, name: str) -> None:
    with pytest.raises(RefusalError):
        committed(tmp_path, "* @example/data\n", name)


def test_head_ignores_staged_edits_and_regular_github_file(tmp_path: Path) -> None:
    write(tmp_path, ".github", "ordinary file")
    write(tmp_path, "CODEOWNERS", "* @example/data\n")
    revision = commit(tmp_path)
    write(tmp_path, "CODEOWNERS", "* @intruder\n")
    git(tmp_path, "add", ".")
    result = read_ownership(tmp_path)
    assert result.revision == revision
    assert result.owners_for("syncs.yml") == ("@example/data",)


def test_owner_identity_case_and_whitespace_comments(tmp_path: Path) -> None:
    committed(tmp_path, "# heading\n* @DATA #comment\n").require_data_owners(
        frozenset({"@data"})
    )


def test_non_utf8_tree_name_refuses(tmp_path: Path) -> None:
    blob = git(tmp_path, "hash-object", "-w", "--stdin")
    tree = (
        subprocess.check_output(
            ["git", "-C", str(tmp_path), "mktree", "-z"],
            input=f"100644 blob {blob}\t".encode() + b"\xff\0",
        )
        .decode()
        .strip()
    )
    revision = git(tmp_path, "commit-tree", tree, "-m", "Invalid name")
    with pytest.raises(RefusalError) as caught:
        read_ownership(tmp_path, revision=revision)
    refusal = caught.value.refusals[0]
    assert refusal.code == codes.CODEOWNERS_ENCODING
    assert refusal.field == "tree:0"
    assert refusal.value == "\ufffd"


UNOWNED = "".join(
    f"/{path} @example/data\n" for path in REVIEW_PATHS if path not in WHEN_PRESENT
)


# An entry with a slash is a folder, any other a file.
FOLDERS = tuple(each for each in WHEN_PRESENT if each.endswith("/"))


def held_in(path: str) -> str:
    """A file that makes a commit hold path: in the folder, or the file itself."""
    return f"{path}held.yml" if path in FOLDERS else path


def test_only_what_a_commit_may_lack_goes_without_an_owner(tmp_path: Path) -> None:
    assert WHEN_PRESENT == ("apps/", "handlers/", "layouts/", "shell/", "styles.css")
    committed(tmp_path, UNOWNED).require_data_owners(OWNERS)
    for path in REVIEW_PATHS:
        if path in WHEN_PRESENT:
            continue
        source = "".join(
            line
            for line in UNOWNED.splitlines(keepends=True)
            if line != f"/{path} @example/data\n"
        )
        with pytest.raises(RefusalError) as caught:
            committed(tmp_path, source).require_data_owners(OWNERS)
        assert caught.value.refusals[0].code == codes.CODEOWNERS_COVERAGE
        assert caught.value.refusals[0].value == path


@pytest.mark.parametrize(
    ("path", "entry"),
    [
        *product(WHEN_PRESENT, ("name", "link", "submodule")),
        # What only a folder can hold.
        *product(FOLDERS, ("file", "hidden")),
        # A folder of the file's own name.
        *((each, "inside") for each in WHEN_PRESENT if each not in FOLDERS),
    ],
)
def test_any_entry_of_the_path_in_the_commit_needs_an_owner(
    tmp_path: Path, path: str, entry: str
) -> None:
    name = path.removesuffix("/")
    first = committed(tmp_path, UNOWNED)
    if entry == "file":
        write(tmp_path, path + "deep/x.txt", "")
    elif entry == "hidden":
        write(tmp_path, path + ".gitkeep", "")
    elif entry == "inside":
        write(tmp_path, f"{path}/x.txt", "")
    elif entry == "name":
        write(tmp_path, name, "")
    elif entry == "link":
        (tmp_path / name).symlink_to("jobs")
    else:
        mode = f"160000,{first.revision},{name}"
        git(tmp_path, "update-index", "--add", "--cacheinfo", mode)
        git(tmp_path, "commit", "-qm", "Add a submodule")
    if entry != "submodule":
        commit(tmp_path)
    with pytest.raises(RefusalError) as caught:
        read_ownership(tmp_path).require_data_owners(OWNERS)
    assert caught.value.refusals[0].code in (
        codes.CODEOWNERS_COVERAGE,
        codes.CODEOWNERS_UNSAFE,
    )
    assert caught.value.refusals[0].value == path
    # The commit before it is still judged by its own tree.
    read_ownership(tmp_path, revision=first.revision).require_data_owners(OWNERS)


@pytest.mark.parametrize("path", WHEN_PRESENT)
def test_each_commit_is_judged_by_its_own_tree(tmp_path: Path, path: str) -> None:
    write(tmp_path, held_in(path), "")
    held = committed(tmp_path, UNOWNED).revision
    git(tmp_path, "rm", "-q", held_in(path))
    lacking = commit(tmp_path)
    for base, proposed in ((held, lacking), (lacking, held)):
        with pytest.raises(RefusalError) as caught:
            compare_ownership(tmp_path, base, proposed, OWNERS)
        assert caught.value.refusals[0].value == path
    write(tmp_path, held_in(path), "")
    owned = committed(tmp_path, UNOWNED + f"/{path} @example/data\n").revision
    compare_ownership(tmp_path, lacking, owned, OWNERS)
    stranger = committed(tmp_path, UNOWNED + f"/{path} @intruder\n").revision
    with pytest.raises(RefusalError):
        compare_ownership(tmp_path, lacking, stranger, OWNERS)


def test_the_working_tree_never_decides_what_a_commit_holds(tmp_path: Path) -> None:
    write(tmp_path, "apps/held.yml", "")
    committed(tmp_path, UNOWNED)
    (tmp_path / "apps/held.yml").unlink()
    with pytest.raises(RefusalError):
        read_ownership(tmp_path).require_data_owners(OWNERS)


@pytest.mark.parametrize("folder", WHEN_PRESENT)
def test_a_named_path_and_a_file_without_a_commit_stay_strict(
    tmp_path: Path, folder: str
) -> None:
    with pytest.raises(RefusalError):
        committed(tmp_path, UNOWNED).require_data_owners(OWNERS, (folder,))
    # Every other folder has an owner, so only the one asked about can be refused.
    others = "".join(
        f"/{each} @example/data\n" for each in WHEN_PRESENT if each != folder
    )
    source = f"{UNOWNED}{others}".encode()
    with pytest.raises(RefusalError) as caught:
        parse_ownership(source, "CODEOWNERS").require_data_owners(OWNERS)
    assert caught.value.refusals[0].value == folder
