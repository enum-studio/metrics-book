"""mb host-metrics install --sized-file hands the stack's sized file to the
collector as a systemd credential, and only a file root alone can change."""

from pathlib import Path

import pytest
from host_metrics_support import ExecutorFake, Host

from metrics_book import sizing
from metrics_book.assets import ASSETS
from metrics_book.host_metrics_install import install, render_service
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError

SHIPPED = (ASSETS / "stack/monitoring/host_metrics.service").read_text()
SIZED = Path("/etc/metrics-book/acme.sizing.env")


def test_the_sized_file_becomes_a_credential_beside_the_kernel_settings() -> None:
    plain = render_service(SHIPPED, "acme", Path("/textfiles"))
    sized = render_service(SHIPPED, "acme", Path("/textfiles"), SIZED)
    assert "sizing.env" not in plain
    added = set(sized.splitlines()) - set(plain.splitlines())
    assert added == {f"LoadCredential=sizing.env:{SIZED}"}


def test_a_dry_run_shows_the_credential_without_reading_the_file(
    host: Host,
) -> None:
    outcome = install(
        "acme",
        host.textfiles,
        paths=host.paths,
        executor=ExecutorFake(),
        dry_run=True,
        sized_file=SIZED,
    )
    service = outcome.files[str(host.units[0].relative_to(host.root))].decode()
    assert f"LoadCredential=sizing.env:{SIZED}" in service


@pytest.mark.parametrize(
    "path",
    [
        "acme.sizing.env",
        "/etc/metrics-book/acme.env",
        "/etc/metrics-book/../shadow.sizing.env",
        "/etc/metrics-book/acme sizing.sizing.env",
        "/etc/metrics-book/acme.sizing.env\nExecStartPre=/bin/sh",
    ],
)
def test_a_path_that_is_not_plain_refuses(host: Host, path: str) -> None:
    with pytest.raises(RefusalError) as refused:
        install(
            "acme",
            host.textfiles,
            paths=host.paths,
            executor=ExecutorFake(),
            dry_run=True,
            sized_file=Path(path),
        )
    assert refused.value.refusals[0].code == codes.HOST_METRICS_PATH_INVALID
    assert refused.value.refusals[0].field == "--sized-file"


@pytest.mark.parametrize("content", ["own", "foreign", "missing"])
def test_a_file_another_user_could_change_or_apply_did_not_write_refuses(
    host: Host, tmp_path: Path, content: str
) -> None:
    path = tmp_path / "acme.sizing.env"
    if content != "missing":
        path.write_text(
            sizing.HEADER + "\n" if content == "own" else "POSTGRES_PASSWORD=x\n"
        )
    with pytest.raises(RefusalError) as refused:
        install(
            "acme",
            host.textfiles,
            paths=host.paths,
            executor=host.executor,
            euid=lambda: 0,
            system=lambda: "Linux",
            sized_file=path,
        )
    # The test runs as an ordinary user, so even apply's own file is not root's.
    assert refused.value.refusals[0].field == "--sized-file"
    assert not host.units[0].exists()
