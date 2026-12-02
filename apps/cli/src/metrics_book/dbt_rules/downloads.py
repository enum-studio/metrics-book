import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path


def core_checkout() -> Path | None:
    checkout = Path(__file__).resolve().parents[5]
    # Installed wheels and images have no core source checkout to write into.
    if (checkout / ".git").exists() and (checkout / "stack/testkit").is_dir():
        return checkout
    return None


@contextmanager
def downloads_environment(checkout: Path | None) -> Iterator[dict[str, str]]:
    if checkout is None:
        yield {}
        return
    root = checkout / ".cache/dbt-downloads"
    root.mkdir(parents=True, exist_ok=True)
    # dbt does not clean a directory named by DBT_DOWNLOADS_DIR, even on success.
    with tempfile.TemporaryDirectory(dir=root, prefix="run-") as directory:
        yield {"DBT_DOWNLOADS_DIR": directory}
