import pytest

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote.authentication import resolve_credential


def test_reads_can_resolve_without_credentials() -> None:
    credential = resolve_credential("http://localhost:3000", allow_anonymous=True)
    assert credential.source == "anonymous"
    assert credential.bearer is None
    assert credential.sensitive_values == ()


def test_writes_still_require_login() -> None:
    with pytest.raises(RefusalError) as caught:
        resolve_credential("http://localhost:3000")
    assert caught.value.refusals[0].code == codes.AUTH_MISSING
    assert "mb login" in caught.value.refusals[0].suggestion
