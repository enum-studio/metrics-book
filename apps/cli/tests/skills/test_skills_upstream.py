from pathlib import Path

import httpx
import pytest

from metrics_book.skills import upstream as upstream_module
from metrics_book.skills.errors import UpstreamError
from metrics_book.skills.upstream import GitHubUpstream

SHA = "a" * 40


def upstream_answering(
    seen: list[httpx.Request], response: httpx.Response
) -> GitHubUpstream:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return response

    return GitHubUpstream(httpx.MockTransport(handler))


def test_the_archive_is_fetched_from_codeload_at_the_pinned_sha(
    tmp_path: Path,
) -> None:
    seen: list[httpx.Request] = []
    upstream = upstream_answering(seen, httpx.Response(200, content=b"tarball"))

    upstream.download("duckdb/duckdb-skills", SHA, tmp_path / "out.tar.gz")

    assert str(seen[0].url) == (
        f"https://codeload.github.com/duckdb/duckdb-skills/tar.gz/{SHA}"
    )
    assert (tmp_path / "out.tar.gz").read_bytes() == b"tarball"


def test_a_failed_download_names_the_url(tmp_path: Path) -> None:
    upstream = upstream_answering([], httpx.Response(404))

    with pytest.raises(UpstreamError, match=f"codeload.github.com.*{SHA}.*404"):
        upstream.download("duckdb/duckdb-skills", SHA, tmp_path / "out.tar.gz")


def test_a_download_larger_than_the_limit_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(upstream_module, "MAX_DOWNLOAD_BYTES", 10)
    upstream = upstream_answering([], httpx.Response(200, content=b"x" * 11))

    with pytest.raises(UpstreamError, match=r"codeload\.github\.com.*larger than"):
        upstream.download("duckdb/duckdb-skills", SHA, tmp_path / "out.tar.gz")


def test_newest_sha_asks_for_the_head_of_the_default_branch() -> None:
    seen: list[httpx.Request] = []
    upstream = upstream_answering(seen, httpx.Response(200, text=f"{SHA}\n"))

    assert upstream.newest_sha("honojs/skills") == SHA
    assert str(seen[0].url) == "https://api.github.com/repos/honojs/skills/commits/HEAD"
    assert seen[0].headers["accept"] == "application/vnd.github.sha"


def test_an_answer_that_is_not_a_sha_is_refused() -> None:
    upstream = upstream_answering([], httpx.Response(200, text="<html>"))

    with pytest.raises(UpstreamError, match="did not answer with a commit SHA"):
        upstream.newest_sha("honojs/skills")
