"""Prove the release without publishing it: images, signatures, wheel, npm, docs.

Why the release is built this way: docs/decisions/release.md. The images are
built with the workflow's Dockerfiles, context and arguments and pushed to a
registry on 127.0.0.1 only, signed with a throwaway key, and checked for an SBOM
and every requested platform. The native api image is started with no network
and no environment, and must load all its code before it refuses its settings.
The wheel and the sdist are installed in throwaway venvs, the npm packages are
packed and their tarballs' files, version and manifest checked, and the docs
archive is made. Nothing leaves this machine.

It builds and checks the release and runs no test suite: `--heavy` first runs
`release.py verify`'s full proofs, `mb check --all` and the end-to-end suite,
which take hours and belong on the test VM.

Run it with the same cosign version the workflow installs. Keyless signing, the
GHCR push, the PyPI and npm trusted publishers, the first publish of each npm
package, npm provenance, `gh release create`, arm64 runner time and an
anonymous public pull stay unproven until the first real release.

Example: uv run python apps/cli/scripts/release_dry_run.py --version 0.1.0 --json
"""

import argparse
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import release  # the sibling script, found because its folder leads sys.path

ROOT = Path(__file__).resolve().parents[3]
STATE = ROOT / ".metrics_book/state/release-dry-run"
# The image scan refuses to keep its vulnerability list inside a checkout.
SCANS = Path.home() / ".cache/mb"
REPORT = STATE / "report.json"
HOST = "127.0.0.1:5000"
GHCR = "ghcr.io/enum-studio"
REGISTRY_NAME = "mb_p10_05_registry"
BUILDER = "mb_p10_05_builder"
# The builder's state volume outlives the run, and BuildKit's own limit is a
# share of the disk: by 22 December 2026 it held 63 GB on one test server. With
# this, BuildKit drops the longest unused cache when it starts and after a build.
BUILDER_CONFIG = """[worker.oci]
  gc = true
  maxUsedSpace = "20GB"
"""
# The pins are in the spec's Versions table; the workflow installs the same cosign.
REGISTRY_IMAGE = (
    "registry:3@sha256:82f6ff4a7f982960c8aa51617fea3aabc485df6e55cce80d22deb1de36f1bc3c"
)
COSIGN_VERSION = "v3.1.4"
COSIGN_DIGEST = (
    "sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d"
)
COSIGN_IMAGE = f"ghcr.io/sigstore/cosign/cosign:{COSIGN_VERSION}@{COSIGN_DIGEST}"
IMAGES = {"api": "apps/api/Dockerfile", "jobs": "stack/runner/Dockerfile"}
# The npm packages release.yml publishes, with the files each tarball holds
# beside NPM_COMMON_FILES; None takes the package.json's own `files` list.
NPM_PACKAGES: dict[str, tuple[str, ...] | None] = {
    "packages/app": (
        "dist/browser.d.ts",
        "dist/browser.js",
        "dist/server.d.ts",
        "dist/server.js",
        "vectors.json",
    ),
    "packages/client": (
        "dist/index.d.ts",
        "dist/index.js",
        "dist/openapi.json",
        "dist/refusal-codes.d.ts",
        "dist/refusal-codes.js",
        "dist/schema.d.ts",
    ),
    "packages/tokens": None,
}
NPM_COMMON_FILES = ("LICENSE", "README.md", "package.json")
# npm runs these on a consumer's install; a published package carries none.
NPM_INSTALL_SCRIPTS = ("preinstall", "install", "postinstall", "prepare")

BUILDER_UNREACHABLE = "dry_run.builder_unreachable"
COMMAND_FAILED = "dry_run.command_failed"
CHECK_FAILED = "dry_run.check_failed"
CLEANUP_FAILED = "dry_run.cleanup_failed"
STOPPED = "dry_run.stopped"
ALREADY_RUNNING = "dry_run.already_running"
API_START = "dry_run.api_image_start"
# The image's CMD runs the migration first, then the server: each imports
# modules the other does not.
API_ENTRIES = ("dist/db/migrate.js", "dist/main.js")
# What node prints when an image cannot load its own code, as 0.5.19's api
# could not (#751). Any of them fails the check, whatever else is printed.
LOAD_ERRORS = ("ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED", "SyntaxError")
# With no environment the api stops at its first required setting (config.ts):
# reaching that error means every module it imports at start has loaded.
CONFIG_ERROR = re.compile(r"\bError: [A-Z][A-Z0-9_]* is not set\b")
# What the pinned cosign v3 prints when the key does not match the signature.
MISMATCH = "accepted signatures do not match threshold"


class DryRunError(Exception):
    def __init__(
        self, code: str, field: str, value: object, rule: str, suggestion: str
    ) -> None:
        self.result: dict[str, Any] = dict(
            ok=False,
            code=code,
            field=field,
            value=value,
            rule=rule,
            suggestion=suggestion,
        )
        super().__init__(rule)


def expect(condition: bool, field: str, value: object, rule: str) -> None:
    if not condition:
        raise DryRunError(
            CHECK_FAILED,
            field,
            value,
            rule,
            "Fix the release and run the dry run again.",
        )


def run(argv: list[str], *, cwd: Path = ROOT, env: dict[str, str] | None = None) -> str:
    done = subprocess.run(
        argv,
        check=False,
        cwd=cwd,
        env=None if env is None else {**os.environ, **env},
        capture_output=True,
        text=True,
    )
    if done.returncode:
        raise DryRunError(
            COMMAND_FAILED,
            "command",
            dict(argv=argv, exit_code=done.returncode, stderr=done.stderr[-400:]),
            "Every command of the dry run must exit 0.",
            "Fix the failure the stderr shows and run the dry run again.",
        )
    return done.stdout


def docker_json(argv: list[str]) -> Any:
    inspected = run(["docker", "buildx", "imagetools", "inspect", *argv])
    return json.loads(inspected)


def registry_bytes(repository: str, digest: str) -> int:
    """The compressed size of the image's layers and config, as the registry has it."""
    manifest = docker_json(["--raw", f"{repository}@{digest}"])
    if "manifests" in manifest:
        return sum(
            registry_bytes(repository, entry["digest"])
            for entry in manifest["manifests"]
            if entry.get("platform", {}).get("os") != "unknown"
        )
    layers = sum(int(layer["size"]) for layer in manifest["layers"])
    return int(manifest["config"]["size"]) + layers


@contextmanager
def step(steps: list[dict[str, Any]], name: str) -> Iterator[dict[str, Any]]:
    values: dict[str, Any] = {}
    started = time.monotonic()
    try:
        yield values
    finally:
        seconds = round(time.monotonic() - started, 1)
        steps.append(dict(name=name, seconds=seconds, **values))


def native_platform() -> str:
    return (
        "linux/arm64" if platform.machine() in ("arm64", "aarch64") else "linux/amd64"
    )


def cosign(keys: Path, *arguments: str) -> str:
    return run(
        [
            *("docker", "run", "--rm", "--network", "host"),
            *("--user", f"{os.getuid()}:{os.getgid()}"),
            *("-v", f"{keys}:/keys", "-w", "/keys", "-e", "COSIGN_PASSWORD="),
            *(COSIGN_IMAGE, *arguments),
        ]
    )


def refuse_if_running() -> None:
    """Refuse while another dry run on this Docker holds the registry or builder.

    Their names are fixed, so a second run would fail to make them, and must
    not remove the first run's in its cleanup.
    """
    held = [
        name
        for name, argv in (
            (REGISTRY_NAME, ["docker", "container", "inspect", REGISTRY_NAME]),
            (BUILDER, ["docker", "buildx", "inspect", BUILDER]),
        )
        if subprocess.run(argv, check=False, capture_output=True).returncode == 0
    ]
    if held:
        raise DryRunError(
            ALREADY_RUNNING,
            "docker",
            held,
            "One dry run at a time on a Docker host: the registry and the "
            "builder have fixed names.",
            "Wait for the other dry run to finish. If none is running, remove "
            f"what a stopped one left with docker rm -f {REGISTRY_NAME} and "
            f"docker buildx rm --keep-state {BUILDER}, then run it again.",
        )


def start_registry(owned: dict[str, bool]) -> None:
    # A tmpfs keeps the image's VOLUME from leaving an anonymous volume behind.
    run(
        [
            *("docker", "run", "-d", "--rm", "--name", REGISTRY_NAME),
            *("--tmpfs", "/var/lib/registry", "-p", f"{HOST}:5000", REGISTRY_IMAGE),
        ]
    )
    # Only now is it this run's to remove: a refused create may have met
    # another run's registry.
    owned["registry"] = True
    for _ in range(60):
        try:
            urllib.request.urlopen(f"http://{HOST}/v2/", timeout=30).close()
            return
        except (urllib.error.URLError, OSError):
            time.sleep(0.5)
    expect(False, "registry", HOST, "The registry must answer on 127.0.0.1:5000.")


def start_builder(work: Path, owned: dict[str, bool]) -> None:
    store = json.loads(run(["docker", "info", "--format", "{{json .DriverStatus}}"]))
    expect(
        ["driver-type", "io.containerd.snapshotter.v1"] in store,
        "image_store",
        store,
        "Enable Docker's containerd image store to retain loaded attestations.",
    )
    config = work / "buildkitd.toml"
    config.write_text(BUILDER_CONFIG)
    run(
        [
            *("docker", "buildx", "create", "--name", BUILDER, "--bootstrap"),
            *("--driver", "docker-container", "--driver-opt", "network=host"),
            *("--buildkitd-config", str(config)),
        ]
    )
    owned["builder"] = True
    # A build that pushes proves the builder can reach the registry.
    context = work / "preflight"
    context.mkdir()
    (context / "Dockerfile").write_text("FROM scratch\nLABEL mb.preflight=1\n")
    try:
        run(
            [
                *("docker", "buildx", "build", "--builder", BUILDER, "--push"),
                *("--tag", f"{HOST}/preflight:1", str(context)),
            ]
        )
    except DryRunError as error:
        if error.result["code"] == STOPPED:
            raise
        raise DryRunError(
            BUILDER_UNREACHABLE,
            "builder",
            BUILDER,
            "The buildx builder must reach the registry on 127.0.0.1:5000.",
            "Check Docker's host networking, then run the dry run again.",
        ) from error


def scan_image(tag: str, scans: Path) -> None:
    """Scan with the list kept under `scans`, and name every finding that refuses."""
    scan = [sys.executable, "-m", "metrics_book.checks.image_scan", "--require-images"]
    done = subprocess.run(
        [*scan, tag],
        check=False,
        cwd=ROOT,
        # The scanner keeps its list under RUNNER_TEMP when that is set.
        env={**os.environ, "RUNNER_TEMP": str(scans)},
        capture_output=True,
        text=True,
    )
    if done.returncode:
        found = []
        for line in done.stdout.splitlines():
            try:
                finding = json.loads(line)
            except ValueError:
                continue
            if isinstance(finding, dict) and finding.get("level") != "warning":
                found.append(finding.get("what") or finding)
        raise DryRunError(
            CHECK_FAILED,
            "image_scan",
            found or dict(exit_code=done.returncode, stderr=done.stderr[-400:]),
            "The release refuses an image with a fixable HIGH or CRITICAL finding.",
            "Move the package to the fixed version and run the dry run again.",
        )


def build_image(
    name: str,
    version: str,
    platforms: list[str],
    commit: str,
    work: Path,
    scans: Path,
) -> dict[str, Any]:
    repository = f"{HOST}/metrics-book-{name}"
    labels = {
        "org.opencontainers.image.source": "https://github.com/enum-studio/metrics-book",
        "org.opencontainers.image.revision": commit,
        "org.opencontainers.image.version": version,
    }
    digests = []
    for each in platforms:
        metadata = work / f"{name}-{each.split('/')[1]}.json"
        tag = f"{repository}:{work.name}-{each.split('/')[1]}"
        run(
            ["docker", "buildx", "build", "--builder", BUILDER]
            + ["--file", IMAGES[name], "--platform", each]
            + ["--build-arg", f"GIT_SHA={commit}"]
            + ["--sbom=true", "--provenance=mode=max"]
            + [option for k, v in labels.items() for option in ("--label", f"{k}={v}")]
            + ["--load", "--tag", tag]
            + ["--metadata-file", str(metadata), str(ROOT)]
        )
        digest = json.loads(metadata.read_text())["containerimage.digest"]
        try:
            scan_image(tag, scans)
            run(["docker", "push", tag])
            pushed_digest = docker_json([tag, "--format", "{{json .Manifest}}"])[
                "digest"
            ]
            expect(
                pushed_digest == digest,
                "image_digest",
                dict(built=digest, pushed=pushed_digest),
                "The push must match the scanned build, including attestations.",
            )
            digests.append(pushed_digest)
        finally:
            run(["docker", "image", "rm", tag])
    run(
        ["docker", "buildx", "imagetools", "create", "-t", f"{repository}:{version}"]
        + [f"{repository}@{digest}" for digest in digests]
    )
    manifest = docker_json(
        [f"{repository}:{version}", "--format", "{{json .Manifest}}"]
    )
    return dict(
        image=name,
        repository=repository,
        digest=manifest["digest"],
        platforms=platforms,
        bytes=registry_bytes(repository, manifest["digest"]),
        vulnerability_list=json.loads(
            (scans / "mb/trivy/db/metadata.json").read_text()
        )["UpdatedAt"],
    )


def check_api_start(built: dict[str, Any], native: str) -> dict[str, Any]:
    """Start each entry of the native api image with no network and no environment.

    Each passes when it gets as far as refusing its missing settings, and fails
    on any error node gives for code it cannot load. A failed pull, a container
    Docker could not start and a run past its time are told apart from both.
    """
    reference = f"{built['repository']}@{built['digest']}"
    refused_with = {}
    try:
        pulled = subprocess.run(
            ["docker", "pull", "--quiet", "--platform", native, reference],
            check=False,
            capture_output=True,
            text=True,
        )
        if pulled.returncode:
            raise _api_start_refusal(
                "", "pull", pulled.returncode, False, pulled.stderr
            )
        for entry in API_ENTRIES:
            refused_with[entry] = _start_entry(reference, native, entry)
    finally:
        subprocess.run(
            ["docker", "image", "rm", reference], check=False, capture_output=True
        )
    return dict(platform=native, refused_with=refused_with)


def _start_entry(reference: str, native: str, entry: str) -> str:
    # A name of this run's own, so a container another run left never clashes.
    name = f"mb_dry_run_api_start_{os.getpid()}_{time.monotonic_ns()}"
    argv = [
        *("docker", "run", "--rm", "--name", name, "--network=none"),
        *("--platform", native, "--pull", "never"),
        *("--entrypoint", "node", reference, entry),
    ]
    try:
        done = subprocess.run(
            argv, check=False, capture_output=True, text=True, timeout=300
        )
    except subprocess.TimeoutExpired as error:
        subprocess.run(["docker", "rm", "-f", name], check=False, capture_output=True)
        output = _text(error.stdout) + _text(error.stderr)
        raise _api_start_refusal(entry, "timed_out", None, True, output) from error
    output = done.stdout + done.stderr
    # 125 to 127: Docker could not create or start the container at all.
    if done.returncode in (125, 126, 127):
        raise _api_start_refusal(entry, "container", done.returncode, False, output)
    refused = CONFIG_ERROR.search(output)
    if any(error in output for error in LOAD_ERRORS):
        raise _api_start_refusal(entry, "load_error", done.returncode, False, output)
    if refused is None:
        raise _api_start_refusal(entry, "not_refused", done.returncode, False, output)
    return refused.group(0)


def _text(output: str | bytes | None) -> str:
    if isinstance(output, bytes):
        return output.decode(errors="replace")
    return output or ""


def _api_start_refusal(
    entry: str, failure: str, exit_code: int | None, timed_out: bool, output: str
) -> DryRunError:
    suggestion = {
        "pull": "Check that the image is in the dry run's registry, then run "
        "the dry run again.",
        "container": "Read the Docker error in output, then run the dry run again.",
        "timed_out": "The entry neither failed nor stopped in 300 seconds: read "
        "output for what it waited on.",
    }.get(
        failure,
        "Fix the import the output names, often a file or an exports entry "
        "apps/api/Dockerfile leaves out, then run the dry run again.",
    )
    return DryRunError(
        API_START,
        "api_image",
        dict(
            entry=entry,
            failure=failure,
            exit_code=exit_code,
            timed_out=timed_out,
            load_errors=[error for error in LOAD_ERRORS if error in output],
            output=output[-800:],
        ),
        "Each entry of the api image must load all its code and stop only at "
        "its missing settings when it starts with no environment.",
        suggestion,
    )


def check_attestations(built: dict[str, Any], version: str) -> dict[str, Any]:
    index = docker_json(["--raw", f"{built['repository']}:{version}"])
    images, attested = {}, {}
    for entry in index["manifests"]:
        reference = entry.get("annotations", {}).get("vnd.docker.reference.digest")
        if reference is None:
            images[entry["digest"]] = "/".join(
                entry["platform"][key] for key in ("os", "architecture")
            )
            continue
        layers = docker_json(["--raw", f"{built['repository']}@{entry['digest']}"])[
            "layers"
        ]
        types = [
            layer.get("annotations", {}).get("in-toto.io/predicate-type")
            for layer in layers
        ]
        attested[reference] = [each for each in types if each]
    platforms = sorted(images.values())
    expect(
        platforms == sorted(built["platforms"]),
        "platforms",
        platforms,
        "Every requested platform must be in the manifest.",
    )
    missing = [
        images[digest]
        for digest in images
        if not any("spdx" in each.lower() for each in attested.get(digest, []))
    ]
    expect(missing == [], "sbom", missing, "Every platform needs an SBOM attestation.")
    return dict(image=built["image"], platforms=platforms, sbom=True)


def sign_and_verify(built: dict[str, Any], keys: Path) -> dict[str, Any]:
    ref = f"{built['repository']}@{built['digest']}"
    cosign(
        keys / "a",
        "sign",
        "--yes",
        "--tlog-upload=false",
        "--use-signing-config=false",
        "--key",
        "/keys/cosign.key",
        ref,
    )
    verify = ["verify", "--insecure-ignore-tlog=true", "--key"]
    cosign(keys / "a", *verify, "/keys/cosign.pub", ref)
    try:
        cosign(keys / "b", *verify, "/keys/cosign.pub", ref)
    except DryRunError as error:
        # Only cosign's own mismatch counts: a pull or network failure is not a refusal.
        stderr = str(error.result["value"].get("stderr", ""))
        if MISMATCH not in stderr:
            raise
        return dict(image=built["image"], verified=True, wrong_key_refused=True)
    raise DryRunError(
        CHECK_FAILED,
        "cosign",
        built["image"],
        "A second key must not verify the signature.",
        "Check the cosign version and the verify flags.",
    )


def install(venv: Path, package: Path) -> Path:
    run(["uv", "venv", str(venv)])
    run(["uv", "pip", "install", "--python", str(venv / "bin/python"), str(package)])
    return venv / "bin"


def check_project(project: Path, executable: Path) -> int:
    checked = subprocess.run(
        [str(executable), "check", "--json"],
        check=False,
        cwd=project,
        capture_output=True,
        text=True,
    )
    try:
        document = json.loads(checked.stdout)
    except ValueError:
        document = None
    expect(
        checked.returncode == 0
        and isinstance(document, dict)
        and document.get("ok") is True,
        "mb_check",
        dict(exit_code=checked.returncode),
        "mb check --json in a new project must exit 0 with ok: true.",
    )
    return checked.returncode


def build_packages(version: str, work: Path) -> dict[str, Any]:
    dist = work / "dist"
    run(["uv", "build", "--package", "metrics-book", "--out-dir", str(dist)])
    wheel = next(dist.glob("*.whl"))
    sdist = next(dist.glob("*.tar.gz"))
    metadata = "from importlib.metadata import version; print(version('metrics-book'))"
    bins = {
        kind: install(work / f"venv_{kind}", package)
        for kind, package in (("wheel", wheel), ("sdist", sdist))
    }
    # The version mb reports and the package metadata come from two files.
    for kind, bin_dir in bins.items():
        reported = json.loads(run([str(bin_dir / "mb"), "--version", "--json"]))
        expect(
            reported["data"]["version"] == version,
            f"{kind}_version",
            reported["data"]["version"],
            f"mb --version from the {kind} must print {version}.",
        )
        installed = run([str(bin_dir / "python"), "-I", "-c", metadata]).strip()
        expect(
            installed == version,
            f"{kind}_metadata",
            installed,
            f"The {kind} must install as {version}.",
        )
    bin_dir = bins["wheel"]
    # Outside this checkout: mb init joins an enclosing git repository, and
    # mb check there would check the core itself.
    with tempfile.TemporaryDirectory(prefix="mb_p10_05_") as outside:
        project = Path(outside) / "dry_run_project"
        run(
            [
                str(bin_dir / "mb"),
                "init",
                str(project),
                "--name",
                "dry_run",
                "--code-owner",
                "@metrics-book-release-test",
                "--json",
            ]
        )
        check_exit = check_project(project, bin_dir / "mb")
    return dict(
        wheel_bytes=wheel.stat().st_size,
        sdist_bytes=sdist.stat().st_size,
        mb_check_exit=check_exit,
    )


def check_npm_tarball(
    tarball: Path, folder: str, version: str, shipped: tuple[str, ...]
) -> dict[str, Any]:
    """The tarball release.yml publishes: its files, version and manifest."""
    with tarfile.open(tarball) as archive:
        files = sorted(
            name.removeprefix("package/")
            for name in archive.getnames()
            if not archive.getmember(name).isdir()
        )
        manifest_file = archive.extractfile("package/package.json")
        manifest = json.load(manifest_file) if manifest_file else {}
    name = manifest.get("name")
    expected = sorted({*NPM_COMMON_FILES, *shipped})
    expect(files == expected, f"{name}_files", files, f"{name} ships {expected}.")
    expect(
        manifest.get("version") == version,
        f"{name}_version",
        manifest.get("version"),
        f"{name} is published at {version}.",
    )
    published = (
        "private" not in manifest
        and manifest.get("publishConfig", {}).get("access") == "public"
        and manifest.get("publishConfig", {}).get("provenance") is True
        and manifest.get("repository", {}).get("directory") == folder
        and "workspace:" not in json.dumps(manifest.get("dependencies", {}))
    )
    expect(
        published,
        f"{name}_manifest",
        {key: manifest.get(key) for key in ("private", "publishConfig", "repository")},
        f"{name} is public, with provenance, from {folder}, and names no workspace.",
    )
    lifecycle = sorted(set(manifest.get("scripts", {})) & set(NPM_INSTALL_SCRIPTS))
    expect(
        not lifecycle,
        f"{name}_install_scripts",
        lifecycle,
        f"{name} runs nothing on install: no {', '.join(NPM_INSTALL_SCRIPTS)} script.",
    )
    expect(
        "engines" not in manifest,
        f"{name}_engines",
        manifest.get("engines"),
        f"{name} names no engines, so engine-strict installs on any Node take it.",
    )
    return dict(name=name, version=version, files=files, bytes=tarball.stat().st_size)


def npm_packages(version: str, work: Path) -> list[dict[str, Any]]:
    """Pack each npm package the way release.yml does and check each tarball."""
    out = work / "npm"
    packed = []
    for folder, shipped in NPM_PACKAGES.items():
        manifest = json.loads((ROOT / folder / "package.json").read_text())
        before = set(out.glob("*.tgz")) if out.is_dir() else set()
        run(["pnpm", "--dir", folder, "pack", "--pack-destination", str(out)])
        (tarball,) = set(out.glob("*.tgz")) - before
        packed.append(
            check_npm_tarball(
                tarball, folder, version, shipped or tuple(manifest["files"])
            )
        )
    return packed


def docs_archive(version: str, work: Path) -> dict[str, Any]:
    def runner(
        argv: list[str],
        cwd: Path,
        *,
        env: Mapping[str, str] | None = None,
        stream: bool = False,
    ) -> str:
        return run(argv, cwd=cwd, env=None if env is None else dict(env))

    result = release.docs_archive(ROOT, version, work / "docs", run=runner)
    return dict(bytes=result["bytes"], sha256=result["sha256"])


def keep_locally(built: list[dict[str, Any]], version: str, native: str) -> list[str]:
    """Tag what was built for the native platform where `mb build` looks for it."""
    tags = []
    for item in built:
        source = f"{item['repository']}:{version}"
        target = f"{GHCR}/metrics-book-{item['image']}:{version}"
        run(["docker", "pull", "--platform", native, source])
        run(["docker", "tag", source, target])
        run(["docker", "rmi", source])
        tags.append(target)
    return tags


def cleanup(registry: bool, builder: bool, paths: list[Path]) -> list[dict[str, Any]]:
    """Remove only what this run made; return every removal that failed.

    The builder's state volume `buildx_buildkit_mb_p10_05_builder0_state` is kept
    on purpose, because a script never removes a volume. The next run reuses it,
    and BUILDER_CONFIG caps what it holds.
    """
    failed: list[dict[str, Any]] = []
    commands = [["docker", "rm", "-f", REGISTRY_NAME]] * registry + [
        ["docker", "buildx", "rm", "--keep-state", BUILDER]
    ] * builder
    for argv in commands:
        done = subprocess.run(argv, check=False, capture_output=True, text=True)
        if done.returncode:
            failed.append(
                dict(argv=argv, exit_code=done.returncode, stderr=done.stderr[-400:])
            )

    def remember(_: object, path: str, error: BaseException) -> None:
        failed.append(dict(path=path, error=str(error)))

    for path in paths:
        if path.exists():
            shutil.rmtree(path, onexc=remember)
    return failed


def verify_heavy_proofs(root: Path) -> None:
    def runner(
        argv: list[str],
        cwd: Path,
        *,
        env: Mapping[str, str] | None = None,
        stream: bool = False,
    ) -> str:
        return run(argv, cwd=cwd, env=None if env is None else dict(env))

    release.verify_heavy_proofs(root, run=runner)


def dry_run(
    version: str,
    native_only: bool,
    keep: bool,
    cleanup_failed: list[dict[str, Any]],
    *,
    heavy: bool = False,
) -> dict[str, Any]:
    if heavy:
        verify_heavy_proofs(ROOT)
    steps: list[dict[str, Any]] = []
    native = native_platform()
    platforms = [native] if native_only else ["linux/amd64", "linux/arm64"]
    commit = run(["git", "rev-parse", "HEAD"]).strip()
    STATE.mkdir(parents=True, exist_ok=True)
    keys, work = STATE / "keys", Path(tempfile.mkdtemp(dir=STATE, prefix="work_"))
    # A folder of its own, so the scan fetches the newest vulnerability list as
    # the release does. The shared copy beside it is reused for up to a day: on
    # 23 December 2026 a dry run passed with one that lacked the advisory the
    # release then stopped at.
    SCANS.mkdir(parents=True, exist_ok=True)
    scans = Path(tempfile.mkdtemp(dir=SCANS, prefix="dry_run_"))
    owned = {"registry": False, "builder": False}
    started = time.monotonic()
    try:
        with step(steps, "registry"):
            refuse_if_running()
            start_registry(owned)
        with step(steps, "builder") as values:
            start_builder(work, owned)
            values["builder"] = BUILDER
        built = []
        for name in IMAGES:
            with step(steps, f"build_{name}") as values:
                built.append(build_image(name, version, platforms, commit, work, scans))
                values.update(built[-1])
        with step(steps, "api_start") as values:
            api = next(item for item in built if item["image"] == "api")
            values.update(check_api_start(api, native))
        with step(steps, "attestations") as values:
            values["images"] = [check_attestations(item, version) for item in built]
        with step(steps, "signatures") as values:
            for sub in ("a", "b"):
                (keys / sub).mkdir(parents=True)
                cosign(keys / sub, "generate-key-pair")
            values["cosign"] = COSIGN_VERSION
            values["images"] = [sign_and_verify(item, keys) for item in built]
        with step(steps, "packages") as values:
            values.update(build_packages(version, work))
        with step(steps, "npm_packages") as values:
            values["packages"] = npm_packages(version, work)
        with step(steps, "docs_archive") as values:
            values.update(docs_archive(version, work))
        if keep:
            with step(steps, "keep_images") as values:
                values["tags"] = keep_locally(built, version, native)
    finally:
        # A second Ctrl-C or TERM must not cut the cleanup short; the caller's
        # handlers come back once it is done.
        previous = {
            each: signal.signal(each, signal.SIG_IGN)
            for each in (signal.SIGINT, signal.SIGTERM)
        }
        try:
            cleanup_failed.extend(
                cleanup(
                    owned["registry"],
                    owned["builder"],
                    [keys, scans] + ([] if keep else [work]),
                )
            )
        finally:
            for each, handler in previous.items():
                if handler is not None:
                    signal.signal(each, handler)
    return dict(
        ok=True,
        command="release-dry-run",
        version=version,
        heavy_proofs=heavy,
        platforms=platforms,
        commit=commit,
        seconds=round(time.monotonic() - started, 1),
        steps=steps,
        unproven=[
            "keyless OIDC signing",
            "the GHCR push and its package visibility",
            "the PyPI trusted publisher",
            "the npm trusted publisher and npm publish --dry-run",
            "the first publish of each npm package",
            "npm provenance on the published versions",
            "gh release create",
            "arm64 runner time",
            "an anonymous public pull",
        ],
    )


def stop_on_signal(number: int, _: object) -> None:
    """Ends the dry run with a refusal: its finally removes the registry and builder."""
    # A second signal would cut that cleanup short.
    for each in (signal.SIGINT, signal.SIGTERM):
        signal.signal(each, signal.SIG_IGN)
    raise DryRunError(
        STOPPED,
        "signal",
        signal.Signals(number).name,
        "The dry run was stopped before it finished.",
        "Run the dry run again.",
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--version", required=True)
    parser.add_argument("--native-only", action="store_true")
    parser.add_argument("--keep", action="store_true")
    parser.add_argument(
        "--heavy",
        action="store_true",
        help="Run mb check --all and the end-to-end suite before building.",
    )
    parser.add_argument("--json", action="store_true")
    options = parser.parse_args(argv)
    # A stopped dry run still removes its registry and builder and writes its report.
    handlers = {
        each: signal.signal(each, stop_on_signal)
        for each in (signal.SIGINT, signal.SIGTERM)
    }
    cleanup_failed: list[dict[str, Any]] = []
    try:
        result = dry_run(
            options.version,
            options.native_only,
            options.keep,
            cleanup_failed,
            heavy=options.heavy,
        )
    except DryRunError as error:
        result = error.result
    finally:
        for each, handler in handlers.items():
            signal.signal(each, handler)
    result["cleanup_failed"] = cleanup_failed
    if cleanup_failed and result["ok"]:
        result.update(
            ok=False,
            code=CLEANUP_FAILED,
            field="cleanup",
            value=cleanup_failed,
            rule="The dry run must remove everything it made.",
            suggestion="Remove what cleanup_failed names, then run the dry run again.",
        )
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(json.dumps(result, indent=2) + "\n")
    if options.json:
        print(json.dumps(result))
    elif result["ok"]:
        for each in result["steps"]:
            print(f"{each['name']}: {each['seconds']}s")
    else:
        print(f"{result['code']}: {result['rule']} {result['suggestion']}")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
