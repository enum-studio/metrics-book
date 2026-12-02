import json
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]


def test_api_runtime_resolves_every_shared_chart_export(tmp_path: Path) -> None:
    dockerfile = (ROOT / "apps/api/Dockerfile").read_text()
    declaration = re.search(
        r"COPY <<EOF packages/charts/package.json\n(.*?)\nEOF", dockerfile, re.S
    )
    assert declaration is not None
    runtime_manifest = json.loads(declaration[1])
    source_manifest = json.loads((ROOT / "packages/charts/package.json").read_text())
    expected = {
        name: value["default"].replace("./src/", "./dist/").removesuffix(".ts") + ".js"
        for name, value in source_manifest["exports"].items()
    }
    assert runtime_manifest["exports"] == expected
    package = tmp_path / "node_modules/@metrics-book/charts"
    package.mkdir(parents=True)
    (package / "package.json").write_text(json.dumps(runtime_manifest))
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
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            "import assert from 'node:assert/strict'; "
            "const exports = JSON.parse(process.argv[1]); "
            "for (const path of Object.keys(exports)) { "
            "const name = '@metrics-book/charts' "
            "+ (path === '.' ? '' : path.slice(1)); "
            "const module = await import(name); "
            "assert.ok(Object.keys(module).length > 0, name); }",
            json.dumps(expected),
        ],
        cwd=tmp_path,
        check=True,
        capture_output=True,
        text=True,
    )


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
