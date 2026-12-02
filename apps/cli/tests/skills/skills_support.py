"""Builders the skills tests share: crafted archives and local upstream repositories."""

import io
import subprocess
import tarfile
from collections.abc import Mapping
from pathlib import Path

from metrics_book.dbt_packages import package_git_environment


def write_archive(
    path: Path,
    members: Mapping[str, str | tarfile.TarInfo],
    commit: str | None = None,
) -> Path:
    """A gzip tarball. A string value is a file's text; a TarInfo is added as given.

    With a commit, the pax header that GitHub writes for it is added.
    """
    headers = None if commit is None else {"comment": commit}
    with tarfile.open(
        path, "w:gz", format=tarfile.PAX_FORMAT, pax_headers=headers
    ) as tar:
        for name, content in members.items():
            if isinstance(content, tarfile.TarInfo):
                content.name = name
                tar.addfile(content)
                continue
            data = content.encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return path


def link(kind: bytes, target: str) -> tarfile.TarInfo:
    info = tarfile.TarInfo("placeholder")
    info.type = kind
    info.linkname = target
    return info


class CraftedUpstream:
    """Serves one prepared archive for every download, whatever was asked for."""

    def __init__(self, archive: Path) -> None:
        self.archive = archive

    def download(self, repo: str, sha: str, destination: Path) -> None:
        destination.write_bytes(self.archive.read_bytes())

    def newest_sha(self, repo: str) -> str:
        return "a" * 40


class LocalUpstream:
    """Serves local repositories the way GitHub serves a source: no network.

    A repository is made with `commit`; `download` returns `git archive` output,
    which is laid out like GitHub's tarball (one folder, named <name>-<sha>).
    """

    def __init__(self, base: Path) -> None:
        self.base = base
        self.downloads: list[tuple[str, str]] = []

    def commit(self, repo: str, files: Mapping[str, str]) -> str:
        """Writes files into the repository, commits them, returns the commit."""
        directory = self.base / repo
        if not directory.exists():
            directory.mkdir(parents=True)
            self._run(repo, "init", "--quiet", "--initial-branch=main")
        for name, text in files.items():
            (directory / name).parent.mkdir(parents=True, exist_ok=True)
            (directory / name).write_text(text)
        self._run(repo, "add", "--all")
        identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"]
        self._run(repo, *identity, "-c", "commit.gpgsign=false", "commit", "-qm", "c")
        return self.newest_sha(repo)

    def download(self, repo: str, sha: str, destination: Path) -> None:
        self.downloads.append((repo, sha))
        prefix = f"{repo.split('/')[1]}-{sha}/"
        self._run(
            repo,
            "archive",
            "--format=tar.gz",
            f"--prefix={prefix}",
            f"--output={destination}",
            sha,
        )

    def newest_sha(self, repo: str) -> str:
        return self._run(repo, "rev-parse", "HEAD").strip()

    def _run(self, repo: str, *arguments: str) -> str:
        return subprocess.run(
            ["git", *arguments],
            cwd=self.base / repo,
            env=package_git_environment(),
            capture_output=True,
            text=True,
            check=True,
        ).stdout
