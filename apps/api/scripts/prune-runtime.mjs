import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const [packageRoot, storePath] = process.argv
  .slice(2)
  .map((path) => resolve(path));
const retained = new Set();
const visited = new Set();
const runtimeBinaries = new Set();

function dependencyPath(directory, name) {
  for (let parent = directory; ; parent = dirname(parent)) {
    const candidate = join(parent, "node_modules", name);
    if (existsSync(candidate)) return realpathSync(candidate);
    if (parent === dirname(parent)) return undefined;
  }
}

function visit(directory) {
  directory = realpathSync(directory);
  if (visited.has(directory)) return;
  visited.add(directory);
  const location = relative(storePath, directory);
  if (!location.startsWith(`..${sep}`) && location !== "..") {
    retained.add(location.split(sep)[0]);
  }
  const manifest = JSON.parse(
    readFileSync(join(directory, "package.json"), "utf8"),
  );
  for (const name of typeof manifest.bin === "string"
    ? [manifest.name.split("/").at(-1)]
    : Object.keys(manifest.bin ?? {})) {
    runtimeBinaries.add(name);
  }
  const optional = manifest.optionalDependencies ?? {};
  const requiredPeers = Object.keys(manifest.peerDependencies ?? {}).filter(
    (name) => !manifest.peerDependenciesMeta?.[name]?.optional,
  );
  const required = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...requiredPeers,
  ]);
  for (const name of new Set([...required, ...Object.keys(optional)])) {
    const dependency = dependencyPath(directory, name);
    if (dependency) visit(dependency);
    else if (required.has(name) && !(name in optional)) {
      throw new Error(`Missing runtime dependency ${name} of ${manifest.name}`);
    }
  }
}

// Frozen workspace resolutions bind build tools as optional peers. Those peers
// are needed only when another production dependency explicitly imports them.
visit(packageRoot);
// pnpm's shell shims survive removal of their optional peer's package.
for (const shims of [
  join(dirname(storePath), ".bin"),
  join(storePath, "node_modules/.bin"),
  ...[...visited].map((directory) => join(directory, "node_modules/.bin")),
]) {
  if (!existsSync(shims)) continue;
  for (const name of readdirSync(shims)) {
    if (!runtimeBinaries.has(name)) rmSync(join(shims, name));
  }
}
for (const entry of readdirSync(storePath, { withFileTypes: true })) {
  if (
    entry.isDirectory() &&
    entry.name !== "node_modules" &&
    !retained.has(entry.name)
  ) {
    rmSync(join(storePath, entry.name), { recursive: true });
  }
}
