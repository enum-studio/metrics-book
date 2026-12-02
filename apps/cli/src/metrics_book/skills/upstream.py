"""Where skill sources come from: GitHub, behind a small interface tests replace."""

from pathlib import Path
from typing import Protocol

import httpx

from metrics_book.skills.errors import UpstreamError
from metrics_book.skills.lock import is_sha

# A source repository of skills is a few megabytes. This stops a response that
# is far larger from filling the disk before it can be checked.
MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024


class Upstream(Protocol):
    def download(self, repo: str, sha: str, destination: Path) -> None:
        """Writes the source tarball of repo at sha to destination."""
        ...

    def newest_sha(self, repo: str) -> str:
        """The commit the default branch of repo is at now."""
        ...


class GitHubUpstream:
    def __init__(self, transport: httpx.BaseTransport | None = None) -> None:
        self._transport = transport

    def download(self, repo: str, sha: str, destination: Path) -> None:
        url = f"https://codeload.github.com/{repo}/tar.gz/{sha}"
        received = 0
        try:
            with (
                self._client() as client,
                client.stream("GET", url) as response,
                destination.open("wb") as file,
            ):
                response.raise_for_status()
                for chunk in response.iter_bytes():
                    received += len(chunk)
                    if received > MAX_DOWNLOAD_BYTES:
                        raise UpstreamError(f"{url} is larger than the limit")
                    file.write(chunk)
        except httpx.HTTPError as error:
            raise UpstreamError(f"could not download {url}: {error}") from error

    def newest_sha(self, repo: str) -> str:
        url = f"https://api.github.com/repos/{repo}/commits/HEAD"
        try:
            with self._client() as client:
                response = client.get(
                    url, headers={"Accept": "application/vnd.github.sha"}
                )
                response.raise_for_status()
        except httpx.HTTPError as error:
            raise UpstreamError(f"could not resolve {url}: {error}") from error
        sha = response.text.strip()
        if not is_sha(sha):
            raise UpstreamError(f"{url} did not answer with a commit SHA")
        return sha

    def _client(self) -> httpx.Client:
        return httpx.Client(
            transport=self._transport, follow_redirects=True, timeout=30
        )
