import subprocess

import pytest
from restore_support import child_failure


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (b"inherited hard RLIMIT_CORE is 0", "core_limit_refused"),
        (b"ProjectError: malformed project", "project_load_failed"),
        (b"JobError: invalid job", "job_lookup_failed"),
        (b"ModuleNotFoundError: private module", "module_import_failed"),
        (b"arbitrary failure text", "unclassified"),
    ],
)
def test_child_failure_reveals_identifiers_without_captured_values(
    error: bytes, code: str
) -> None:
    secret = b"synthetic_credential_never_emit"
    stdout = b"authorization=" + secret
    stderr = error + b"\nDATABASE_URL=" + secret
    result = child_failure(subprocess.CompletedProcess([], 1, stdout, stderr))
    assert result == {
        "exit_code": 1,
        "stdout_bytes": len(stdout),
        "stderr_bytes": len(stderr),
        "failures": [code],
    }
    assert secret.decode() not in str(result)


def test_child_failure_classification_reads_only_bounded_output() -> None:
    result = child_failure(
        subprocess.CompletedProcess([], 1, b"", b"x" * 65536 + b"JobError:")
    )
    assert result["failures"] == ["unclassified"]
