import json
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]


def runtime_manifest(repository: Path) -> subprocess.CompletedProcess[str]:
    """Run the api Dockerfile's own step that writes the charts package's manifest."""
    dockerfile = (ROOT / "apps/api/Dockerfile").read_text()
    [script] = re.findall(
        r"^RUN node -e '([^'\n]*package\.runtime\.json[^'\n]*)'$", dockerfile, re.M
    )
    built = "COPY --from=build /repo/packages/charts/dist"
    assert f"{built} packages/charts/dist\n" in dockerfile
    assert f"{built}/package.runtime.json packages/charts/package.json\n" in dockerfile
    return subprocess.run(
        ["node", "-e", script],
        cwd=repository,
        check=False,
        capture_output=True,
        text=True,
    )


def test_api_runtime_resolves_every_shared_chart_export(tmp_path: Path) -> None:
    source = ROOT / "packages/charts/package.json"
    package = tmp_path / "repository/packages/charts"
    package.mkdir(parents=True)
    shutil.copyfile(source, package / "package.json")
    subprocess.run(
        [
            "node",
            str(ROOT / "packages/charts/node_modules/typescript/bin/tsc"),
            "--project",
            str(ROOT / "packages/charts/tsconfig.build.json"),
            "--outDir",
            str(package / "dist"),
        ],
        check=True,
        capture_output=True,
        text=True,
    )

    written = runtime_manifest(tmp_path / "repository")

    assert written.returncode == 0, written.stderr
    exports = json.loads((package / "dist/package.runtime.json").read_text())["exports"]
    assert set(exports) == set(json.loads(source.read_text())["exports"])
    # As in the image: only dist, under the manifest the step wrote.
    installed = tmp_path / "app/node_modules/@metrics-book/charts"
    shutil.copytree(package / "dist", installed / "dist")
    shutil.copyfile(package / "dist/package.runtime.json", installed / "package.json")
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            "import assert from 'node:assert/strict'; "
            "for (const path of JSON.parse(process.argv[1])) { "
            "const name = '@metrics-book/charts' "
            "+ (path === '.' ? '' : path.slice(1)); "
            "const module = await import(name); "
            "assert.ok(Object.keys(module).length > 0, name); }",
            json.dumps(list(exports)),
        ],
        cwd=tmp_path / "app",
        check=True,
        capture_output=True,
        text=True,
    )

    lost = next(path for path in exports if path != ".")
    (package / exports[lost]).unlink()
    refused = runtime_manifest(tmp_path / "repository")
    assert refused.returncode == 1
    assert f"charts: {lost} has no {exports[lost]}" in refused.stderr


def test_api_runtime_excludes_build_tools(tmp_path: Path) -> None:
    runtime = tmp_path / "runtime"
    for name in (
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        ".npmrc",
        "apps/api/package.json",
        "packages/charts/package.json",
    ):
        target = runtime / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, target)
    package = runtime / "apps/api"
    installed = subprocess.run(
        [
            "pnpm",
            "install",
            "--frozen-lockfile",
            "--offline",
            "--prod",
            "--filter",
            "@metrics-book/api...",
        ],
        cwd=runtime,
        check=False,
        capture_output=True,
        text=True,
    )
    assert installed.returncode == 0, installed.stdout + installed.stderr
    subprocess.run(
        [
            "node",
            str(ROOT / "apps/api/scripts/prune-runtime.mjs"),
            str(package),
            str(runtime / "node_modules/.pnpm"),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    names = {
        json.loads(path.read_text())["name"]
        for pattern in (
            "*/node_modules/*/package.json",
            "*/node_modules/@*/*/package.json",
        )
        for path in (runtime / "node_modules/.pnpm").glob(pattern)
    }
    assert not names & {"esbuild", "drizzle-kit", "tsx", "vitest", "vite", "typescript"}
    assert not any(name.startswith("@esbuild/") for name in names)
    assert not any(
        path.name in {"esbuild", "tsc", "tsx", "vitest", "vite"}
        for path in runtime.rglob(".bin/*")
    )
    assert {"better-auth", "drizzle-orm", "pg", "hono"} <= names
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            "for (const name of ['better-auth', '@better-auth/mcp', 'drizzle-orm', "
            "'pg', 'hono', '@resvg/resvg-js']) await import(name);",
        ],
        cwd=package,
        check=True,
        capture_output=True,
        text=True,
    )
