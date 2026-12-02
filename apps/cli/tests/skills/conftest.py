from pathlib import Path

import pytest
from cli_support import Repository
from skills_support import LocalUpstream

from metrics_book.commands import skills as skills_command


@pytest.fixture
def bundled_repository(
    repository: Repository, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Repository:
    upstream = LocalUpstream(tmp_path / "upstream")
    sha = upstream.commit("example/skills", {"query/SKILL.md": "third party\n"})
    repository.write(
        "skills.lock.yml",
        f"format: 1\nsources:\n  - repo: example/skills\n    sha: {sha}\n"
        "    licence: MIT\n    skills:\n      - path: query\n        area: root\n",
    )
    monkeypatch.setattr(skills_command, "upstream", upstream)
    return repository
