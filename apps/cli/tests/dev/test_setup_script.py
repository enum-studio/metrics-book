"""stack/dev/setup.sh run against stand-ins for the tools it calls."""

import shutil
import subprocess
from pathlib import Path

import pytest

# A stand-in prints the version it is told to and records what matters to a test.
NODE = """#!/bin/sh
case "$1" in
  --version) echo "v$STUB_NODE_VERSION" ;;
  --print)
    case "$2" in
      *playwright*) echo "0.0.0-setup-test" ;;
      *) echo "$STUB_PNPM_PIN" ;;
    esac ;;
  -) printf '%s\\n' "$3" > "$STUB_LOG/playwright_verifier" ;;
esac
"""
PNPM = """#!/bin/sh
case "$1" in
  --version) echo "$STUB_PNPM_VERSION" ;;
  install) echo "prompt=$COREPACK_ENABLE_DOWNLOAD_PROMPT" > "$STUB_LOG/pnpm_install" ;;
esac
"""
SILENT = "#!/bin/sh\nexit 0\n"
UNAME = """#!/bin/sh
case "$1" in
  -s) echo "$STUB_OS" ;;
  -m) echo x86_64 ;;
esac
"""
# On a Linux host without passwordless sudo, setup still installs dependencies.
LINUX_TOOLS = {
    "npm": SILENT,
    "id": "#!/bin/sh\necho 1000\n",
    "sudo": "#!/bin/sh\nexit 1\n",
}
SYSTEM_TOOLS = ("dirname", "mkdir", "mktemp", "rm")


def run_setup(
    repo_root: Path,
    tmp_path: Path,
    node: str | None,
    pnpm: str | None,
    os_name: str = "Darwin",
) -> subprocess.CompletedProcess[str]:
    """setup.sh on a machine whose tools are the stand-ins and have these versions."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for tool in SYSTEM_TOOLS:
        found = shutil.which(tool)
        assert found
        (bin_dir / tool).symlink_to(found)
    stand_ins = dict.fromkeys(("uv", "sops", "age", "psql"), SILENT)
    stand_ins["uname"] = UNAME
    if os_name == "Linux":
        stand_ins.update(LINUX_TOOLS)
    if node:
        stand_ins["node"] = NODE
    if pnpm:
        stand_ins["pnpm"] = PNPM
    for name, text in stand_ins.items():
        path = bin_dir / name
        path.write_text(text)
        path.chmod(0o755)
    bash = shutil.which("bash")
    assert bash
    return subprocess.run(
        [bash, str(repo_root / "stack/dev/setup.sh")],
        capture_output=True,
        text=True,
        check=False,
        env={
            "PATH": str(bin_dir),
            "HOME": str(tmp_path / "home"),
            "TMPDIR": str(tmp_path),
            "STUB_OS": os_name,
            "STUB_LOG": str(tmp_path),
            "STUB_NODE_VERSION": node or "",
            "STUB_PNPM_VERSION": pnpm or "",
            "STUB_PNPM_PIN": "11.17.0",
        },
    )


def test_setup_stops_on_a_node_of_another_major_and_says_how_to_get_node_24(
    repo_root: Path, tmp_path: Path
) -> None:
    done = run_setup(repo_root, tmp_path, node="22.14.0", pnpm="11.17.0")

    assert done.returncode != 0
    assert "Node 24 is needed, found v22.14.0" in done.stderr
    assert "nvm" in done.stderr
    assert "ready" not in done.stderr
    assert not (tmp_path / "pnpm_install").exists()


def test_setup_stops_when_there_is_no_node(repo_root: Path, tmp_path: Path) -> None:
    done = run_setup(repo_root, tmp_path, node=None, pnpm=None)

    assert done.returncode != 0
    assert "Node 24 is needed, found none" in done.stderr


def test_setup_stops_on_a_pnpm_of_another_major_and_says_how_to_get_pnpm_11(
    repo_root: Path, tmp_path: Path
) -> None:
    done = run_setup(repo_root, tmp_path, node="24.11.0", pnpm="10.3.0")

    assert done.returncode != 0
    assert "pnpm 11 is needed, found 10.3.0" in done.stderr
    assert "corepack enable" in done.stderr
    assert "npm install --global pnpm@11.17.0" in done.stderr
    assert not (tmp_path / "pnpm_install").exists()


@pytest.mark.parametrize("node", ["24.0.0", "24.11.0"])
@pytest.mark.parametrize("os_name", ["Darwin", "Linux"])
def test_setup_installs_with_corepack_told_never_to_ask_to_download_pnpm(
    repo_root: Path, tmp_path: Path, node: str, os_name: str
) -> None:
    done = run_setup(repo_root, tmp_path, node=node, pnpm="11.17.0", os_name=os_name)

    assert done.returncode == 0, done.stderr
    assert "ready" in done.stderr
    assert (tmp_path / "pnpm_install").read_text() == "prompt=0\n"
    if os_name == "Linux":
        assert (tmp_path / "playwright_verifier").read_text() == "pnpm-lock.yaml\n"
        assert "installing them needs root" in done.stderr
