from pathlib import Path

import pytest

from metrics_book.output.refusal import RefusalError
from metrics_book.remote.authentication import resolve_credential
from metrics_book.remote.client import ApiClient


@pytest.mark.parametrize("existing_folder", [False, True])
def test_no_credentials_need_no_private_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, existing_folder: bool
) -> None:
    home = tmp_path / "real"
    home.mkdir()
    if existing_folder:
        (home / ".config/mb").mkdir(parents=True)
    link = tmp_path / "linked"
    link.symlink_to(home, target_is_directory=True)
    monkeypatch.setenv("HOME", str(link))
    assert (
        resolve_credential("https://demo.invalid", allow_anonymous=True).source
        == "anonymous"
    )
    assert not (home / ".config/mb/credentials.json").exists()
    assert not (home / ".config/mb/.credentials.lock").exists()
    assert not (home / ".config").exists() or existing_folder


def test_private_leaves_keep_the_missing_login_code() -> None:
    with pytest.raises(RefusalError) as caught:
        ApiClient("https://demo.invalid").call("list_connections")
    assert caught.value.refusals[0].code == "auth.missing"


def test_anonymous_client_cannot_reuse_its_credential_for_private_leaves() -> None:
    client = ApiClient("https://demo.invalid")
    client.credential = resolve_credential(client.origin, allow_anonymous=True)
    with pytest.raises(RefusalError) as caught:
        client.call("list_connections")
    assert caught.value.refusals[0].code == "auth.missing"
