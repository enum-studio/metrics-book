import fcntl
import hashlib
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
BUILD = r"""
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const require = createRequire(import.meta.resolve('tsx'));
const {build} = require('esbuild');
const [entry, outfile] = process.argv.slice(1);
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
await build({entryPoints: [entry], outfile, bundle: true, platform: 'node',
  format: 'esm', external: Object.keys({...manifest.dependencies,
    ...manifest.devDependencies}).filter(name => !name.startsWith('@metrics-book/')),
  plugins: [{name: 'source-locations', setup(builder) {
    builder.onLoad({filter: /\.ts$/}, ({path}) => ({loader: 'ts',
      contents: readFileSync(path, 'utf8')
        .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path).href))
        .replaceAll('import.meta.main', 'false')}));
  }}]});
"""


def bootstrap_bundle(
    entry: Path = ROOT / "apps/api/test/monitoring-bootstrap.ts",
) -> Path:
    inputs = [
        entry,
        Path(__file__),
        ROOT / "pnpm-lock.yaml",
        ROOT / "apps/api/package.json",
        ROOT / "apps/api/tsconfig.json",
        ROOT / "packages/charts/package.json",
        ROOT / "packages/charts/tsconfig.json",
    ]
    for folder in ("apps/api/src", "apps/api/test", "packages/charts/src"):
        inputs.extend(sorted((ROOT / folder).rglob("*.ts")))
        inputs.extend(sorted((ROOT / folder).rglob("*.json")))
    inputs.extend(sorted(entry.parent.glob("*.ts")))
    inputs.extend(sorted(entry.parent.glob("*.json")))
    digest = hashlib.sha256()
    for path in inputs:
        digest.update(str(path).encode())
        digest.update(path.read_bytes())
    state = ROOT / ".metrics_book/state" / ("bootstrap-" + os.environ["MB_CLI_RUN_ID"])
    state.mkdir(parents=True, exist_ok=True)
    output = state / (digest.hexdigest() + ".mjs")
    with (state / "bundle.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not (state / "node_modules").exists():
            (state / "node_modules").symlink_to(ROOT / "apps/api/node_modules")
        if not output.exists():
            subprocess.run(
                ["node", "--input-type=module", "-e", BUILD, str(entry), str(output)],
                cwd=ROOT / "apps/api",
                check=True,
                capture_output=True,
                text=True,
            )
    return output
