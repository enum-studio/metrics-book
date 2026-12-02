import os
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import httpx
from testkit import anfra

from metrics_book.dev.images import base_images

CHECKOUT = Path(__file__).resolve().parents[3]
WORKER = os.environ.get("PYTEST_XDIST_WORKER", "main")
IMAGE = base_images(CHECKOUT / "stack/compose.yml")["anfra"]


def names(subprocess: ModuleType, prefix: str) -> list[str]:
    return subprocess.check_output(
        ["docker", "ps", "--all", "--quiet", f"--filter=name={prefix}"], text=True
    ).split()


def test_tool_runs_anfra_and_leaves_nothing(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    prefix = f"mb-{CHECKOUT.name}-{WORKER}-tool-{uuid4().hex[:8]}"
    with anfra.tool(IMAGE, [tmp_path], prefix) as name:
        assert name.startswith(prefix)
        out = subprocess.check_output(
            ["docker", "exec", name, "anfra", "--version"], text=True
        )
        assert "anfra" in out.lower()
        assert names(subprocess, prefix)
    assert names(subprocess, prefix) == []


def test_server_answers_core_status_and_leaves_nothing(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    name = f"mb-{CHECKOUT.name}-{WORKER}-server-{uuid4().hex[:8]}"
    repo = tmp_path / "repo"
    repo.mkdir(mode=0o755)
    with anfra.server(IMAGE, repo, [], name) as url:
        assert httpx.post(f"{url}/api/core.status", json={}).status_code == 200
    assert names(subprocess, name) == []
