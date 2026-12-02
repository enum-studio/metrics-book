import re
from types import ModuleType

from runner_support import REPOSITORY
from testkit.postgres import container_name

# A shell library that needs libsqlite3, which the script below removes.
UNRESOLVED = """
set -e
shell=/opt/chromium/chromium_headless_shell-1/chrome-linux
mkdir -p "$shell"
cp /bin/true "$shell/chrome-headless-shell"
cp /usr/local/lib/python3.13/lib-dynload/_sqlite3.*.so "$shell/libprobe.so"
rm /usr/lib/*-linux-gnu/libsqlite3.so.0*
exec python /opt/prepare_chromium.py
"""


def test_unresolved_library_is_named_with_the_binary_that_needs_it(
    subprocess: ModuleType,
) -> None:
    dockerfile = (REPOSITORY / "stack/runner/Dockerfile").read_text()
    match = re.search(r"^FROM (python:\S+) AS chromium$", dockerfile, re.MULTILINE)
    assert match, "the chromium stage's base image is not pinned in the Dockerfile"
    script = REPOSITORY / "stack/runner/prepare_chromium.py"
    result = subprocess.run(
        [
            "docker",
            "run",
            "--rm",
            "--name",
            container_name() + "_prepare_chromium",
            "--network",
            "none",
            "--volume",
            f"{script}:/opt/prepare_chromium.py:ro",
            match[1],
            "sh",
            "-c",
            UNRESOLVED,
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=180,
    )
    assert result.returncode == 1, result.stdout + result.stderr
    expected = (
        "/opt/chromium/chromium_headless_shell-1/chrome-linux/libprobe.so: "
        "libsqlite3.so.0 => not found"
    )
    assert expected in result.stderr, result.stderr
