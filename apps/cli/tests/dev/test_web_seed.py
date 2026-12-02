from pathlib import Path

import pytest
import testkit
from apps.web.scripts import check_ui_project as seed


def test_api_semantic_uses_testkit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    shared = tmp_path / "shared"
    monkeypatch.setattr(testkit, "semantic", lambda: shared)
    assert seed.prepare_api_semantic() == shared


def test_shared_stack_never_prepares_semantic(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_WEB_SEEDED_STACK", "shared")
    monkeypatch.delenv("MB_PREVIEW_SEMANTIC_STATE", raising=False)
    for name in ("DATABASE_URL", "MIGRATOR_DATABASE_URL"):
        monkeypatch.setenv(name, "host=127.0.0.1 port=1 connect_timeout=1")
    monkeypatch.setattr(
        seed, "prepare_api_semantic", lambda: pytest.fail("checked serving marts")
    )
    with pytest.raises(seed.psycopg.OperationalError):
        seed.seed(tmp_path, tmp_path, "test")


def test_seed_reads_a_previews_build_or_the_shared_api_build(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    shared = tmp_path / "shared"
    monkeypatch.setattr(seed, "prepare_api_semantic", lambda: shared)
    monkeypatch.setenv("MB_PREVIEW_SEMANTIC_STATE", str(tmp_path / "preview"))
    assert seed.seed_semantic() == tmp_path / "preview"
    monkeypatch.delenv("MB_PREVIEW_SEMANTIC_STATE")
    assert seed.seed_semantic() == shared
