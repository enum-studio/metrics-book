"""Secret-handling tools must keep a patched, checksum-verified build chain."""

import re
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def test_go_tools_use_patched_pinned_sources_and_a_readonly_module_graph() -> None:
    text = (ROOT / "stack/runner/Dockerfile").read_text()
    assert re.search(
        r"FROM (--platform=\$BUILDPLATFORM )?"
        r"golang:1\.27\.5-bookworm@sha256:[a-f0-9]{64}",
        text,
    )
    assert "CGO_ENABLED=0" in text and "GOTOOLCHAIN=local" in text
    assert "go mod verify" in text
    # go install, run or get could write to /out without the build flags.
    commands = re.findall(r"\bgo (?:build|install|run|get)\b[^\n]*", text)
    assert len(commands) == 3
    assert all(command.startswith("go build ") for command in commands)
    assert all("-mod=readonly -trimpath" in command for command in commands)
    assert "-modfile" not in text and "-overlay" not in text
    assert "sha256sum --check /tmp/modules.sha256" in text
    # Any of these lets a module skip the checksum database or the locked graph.
    for setting in (
        "GOFLAGS",
        "GONOSUMDB",
        "GONOSUMCHECK",
        "GOINSECURE",
        "GOPRIVATE",
        "GOSUMDB",
        "GOPROXY",
        "-mod=mod",
    ):
        assert setting not in text
    assert "COPY --from=secret_tools /out/ /usr/local/bin/" in text
    assert "getsops/sops/releases" not in text
    assert "FiloSottile/age/releases" not in text
    assert "-X github.com/getsops/sops/v3/version.Version=3.13.3" in text
    assert "-X main.Version=v1.3.2" in text
    # Its release binaries embed a Go with fixable HIGH vulnerabilities.
    assert "aptible/supercronic/releases" not in text
    assert "-X main.Version=v0.2.51" in text
    manifest = (ROOT / "stack/runner/tools/go.mod").read_text()
    checksums = (ROOT / "stack/runner/tools/go.sum").read_text()
    # A replace or toolchain line would build other code under the pinned names.
    assert not re.search(r"^\s*(replace|toolchain)\b", manifest, re.M)
    for module, version in (
        ("github.com/getsops/sops/v3", "v3.13.3"),
        ("filippo.io/age", "v1.3.2"),
        ("github.com/aptible/supercronic", "v0.2.51"),
        ("github.com/go-jose/go-jose/v4", "v4.1.6"),
        ("golang.org/x/crypto", "v0.60.0"),
        ("golang.org/x/net", "v0.64.0"),
        ("golang.org/x/text", "v0.44.0"),
        ("google.golang.org/grpc", "v1.83.2"),
    ):
        assert f"{module} {version}" in manifest
        assert re.search(
            rf"^{re.escape(module)} {re.escape(version)} h1:.+$", checksums, re.M
        )
    assert (
        "!stack/runner/tools"
        in (ROOT / "stack/runner/Dockerfile.dockerignore").read_text()
    )


@pytest.mark.parametrize("path", ["stack/runner/Dockerfile", "apps/api/Dockerfile"])
def test_runtime_installs_patched_libraries_from_signed_snapshots(
    path: str,
) -> None:
    text = (ROOT / path).read_text().rsplit("\nFROM ", 1)[1]
    assert "https://snapshot.debian.org/archive/debian/20261119T000000Z/" in text
    assert (
        "https://snapshot.debian.org/archive/debian-security/20261215T210359Z/" in text
    )
    assert "Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg" in text
    assert "zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1" in text
    assert "libzstd1=1.5.7+dfsg-1+deb13u1" in text
    # CVE-2026-107494 and CVE-2026-124709, fixed HIGH in the base images' OpenSSL.
    assert "libssl3t64=3.5.10-1~deb13u1" in text
    assert "openssl-provider-legacy=3.5.10-1~deb13u1" in text
    # CVE-2026-136270, fixed HIGH in the base images' glibc.
    assert "libc6=2.41-12+deb13u6" in text
    assert "libc-bin=2.41-12+deb13u6" in text
    # CVE-2026-150246, fixed HIGH in the base images' passwd and login.defs.
    assert "passwd=1:4.17.5-0+deb13u1" in text
    assert "login.defs=1:4.17.5-0+deb13u1" in text
    if path == "stack/runner/Dockerfile":
        # The python base also ships the openssl tool.
        assert "openssl=3.5.10-1~deb13u1" in text
    assert "trusted=yes" not in text and "AllowUnauthenticated" not in text
    # Both suites, debian and debian-security, are signed.
    assert text.count("Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg") == 2


def test_api_apt_step_only_borrows_a_ca_bundle() -> None:
    text = (ROOT / "apps/api/Dockerfile").read_text().rsplit("\nFROM ", 1)[1]
    mount = (
        "--mount=type=bind,from=ca_bundle,"
        "source=/etc/ssl/certs/ca-certificates.crt,"
        "target=/tmp/ca-certificates.crt"
    )
    assert text.count(mount) == 1
    assert text.count("-o Acquire::https::CaInfo=/tmp/ca-certificates.crt") == 2
    assert "ca-certificates.crt /" not in text and "COPY --from=ca_bundle" not in text


@pytest.mark.parametrize(
    "path",
    [
        "stack/project/jobs.Dockerfile",
        "apps/cli/src/metrics_book/dev/shipped/project/jobs.Dockerfile",
    ],
)
def test_project_pip_mount_uses_the_runtime_base(path: str) -> None:
    runtime = (ROOT / "stack/runner/Dockerfile").read_text().rsplit("\nFROM ", 1)[1]
    base = runtime.split("\n", 1)[0]
    assert re.fullmatch(r"python:3\.13-slim@sha256:[a-f0-9]{64}", base)
    text = (ROOT / path).read_text()
    mounts = re.findall(
        r"--mount=from=([^,\s]+),source=/usr/local/lib/python3\.13/site-packages/pip,",
        text,
    )
    assert mounts == ["pip"]
    # Every mount onto pip's path, whatever the order of its fields, is that one.
    onto_pip = [
        mount
        for mount in re.findall(r"--mount=(\S+)", text)
        if "target=/usr/local/lib/python3.13/site-packages/pip" in mount.split(",")
    ]
    assert len(onto_pip) == 1
    # BuildKit reads stage names in any case, so one stage alone is named pip.
    assert len(re.findall(r"(?im)^\s*FROM\s.*\sAS\s+pip\s*$", text)) == 1
    # The pip stage is the runtime's own base with pip's bytecode compiled, and
    # nothing else: no other instruction can change what the mount supplies.
    stage = re.findall(r"^FROM (.+) AS pip\n((?:(?!FROM ).*\n)*)", text, re.M)
    assert stage == [
        (
            f"--platform=$BUILDPLATFORM {base}",
            "RUN python3 -I -m compileall -q -j0 "
            "/usr/local/lib/python3.13/site-packages/pip\n\n",
        )
    ]


def test_python_runtime_lock_contains_patched_dependencies() -> None:
    packages = {
        p["name"]: p["version"]
        for p in tomllib.loads((ROOT / "uv.lock").read_text())["package"]
    }
    assert packages["msgpack"] == "1.2.3"
    assert packages["urllib3"] == "2.8.0"
    assert packages["setuptools"] == "84.2.1"
