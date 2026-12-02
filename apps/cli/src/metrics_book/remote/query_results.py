import os
import signal
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from types import FrameType
from typing import IO, NoReturn

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result
from metrics_book.remote import JsonObject
from metrics_book.remote.authentication import Credential
from metrics_book.remote.client import ApiClient
from metrics_book.remote.contracts import WireReply
from metrics_book.remote.results import remote_result


def page_result(reply: WireReply, credential: Credential | None) -> Result:
    assert isinstance(reply.data, dict)
    # Download links are bearer credentials for other clients, never CLI output.
    data: JsonObject = {
        key: value for key, value in reply.data.items() if key != "csv_url"
    }
    result = remote_result(
        data, status_code=reply.status_code, request_id=reply.request_id
    )
    if credential is not None:
        result.details["tightened_paths"] = list(credential.tightened_paths)
    return result


def existing_output(path: Path, field: str, kind: str = "CSV") -> RefusalError:
    return refuse(
        codes.FILESYSTEM,
        f"The {kind} output must not exist yet.",
        field=field,
        value=str(path),
        suggestion=f"Choose a new path or remove {path} first.",
    )


@contextmanager
def csv_destination(
    path: Path, field: str = "--output", kind: str = "CSV"
) -> Iterator[IO[bytes]]:
    if str(path) == "-":
        raise refuse(
            codes.USAGE,
            f"stdout is not a {kind} output file.",
            field=field,
            suggestion="Choose a new local path.",
            exit_code=2,
        )
    if path.exists() or path.is_symlink():
        raise existing_output(path, field, kind)

    def interrupted(signum: int, frame: FrameType | None) -> NoReturn:
        raise refuse(
            codes.REMOTE_NETWORK,
            "The download was interrupted.",
            field=field,
            suggestion="Retry the stored download.",
        )

    previous = signal.signal(signal.SIGTERM, interrupted)
    try:
        with NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.") as target:
            try:
                yield target.file
            except KeyboardInterrupt:
                interrupted(signal.SIGINT, None)
    except OSError:
        raise refuse(
            codes.FILESYSTEM,
            f"The {kind} output could not be written.",
            field=field,
            value=str(path),
            suggestion="Choose a new path in an existing writable folder.",
        ) from None
    finally:
        signal.signal(signal.SIGTERM, previous)


def download_csv(
    client: ApiClient,
    result_id: str,
    output: Path,
    target: IO[bytes],
    field: str = "--output",
) -> Result:
    reply = client.download("download_query_result", {"id": result_id}, target)
    target.flush()
    os.fsync(target.fileno())
    try:
        os.link(target.name, output, follow_symlinks=False)
    except FileExistsError:
        raise existing_output(output, field) from None
    if not os.path.samestat(
        os.stat(output, follow_symlinks=False), os.fstat(target.fileno())
    ):
        output.unlink()
        raise refuse(
            codes.FILESYSTEM,
            "The CSV temporary file was replaced.",
            field=field,
            value=str(output),
            suggestion="Choose a private output folder and retry.",
        )
    result = remote_result(
        None, status_code=reply.status_code, request_id=reply.request_id
    )
    assert client.credential is not None
    result.details.update(
        bytes=target.tell(),
        result_id=result_id,
        tightened_paths=list(client.credential.tightened_paths),
    )
    return Result(changed=(str(output),), details=result.details)
