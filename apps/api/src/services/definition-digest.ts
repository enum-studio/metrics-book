import { createHash } from "node:crypto";
import definitionPaths from "./definition-paths.json" with { type: "json" };
import type { ReviewTreeEntry } from "./sync-review.js";

export function definitionRootValid(entry: ReviewTreeEntry): boolean {
  if (definitionPaths.directories.includes(entry.path))
    return entry.type === "tree" && entry.mode === "040000";
  if (definitionPaths.files.includes(entry.path))
    return entry.type === "blob" && ["100644", "100755"].includes(entry.mode);
  return true;
}

const definitionExcluded = (path: string) =>
  definitionPaths.excluded_paths.some(
    (root) => path === root || path.startsWith(`${root}/`),
  ) ||
  path
    .split("/")
    .some(
      (part) =>
        definitionPaths.excluded_components.includes(part) ||
        definitionPaths.excluded_component_prefixes.some((prefix) =>
          part.startsWith(prefix),
        ) ||
        definitionPaths.excluded_component_suffixes.some((suffix) =>
          part.endsWith(suffix),
        ),
    );
const definitionCovered = (path: string) =>
  definitionPaths.files.includes(path) ||
  definitionPaths.directories.some((root) => path.startsWith(`${root}/`));
// Keep Docker's case-sensitive matching on every build host, including macOS.
const globPattern = (pattern: string) =>
  new RegExp(
    `^${pattern
      .split(/(\*\*\/|\*)/)
      .map((part) =>
        part === "**/"
          ? "(?:[^/]+/)*"
          : part === "*"
            ? "[^/]*"
            : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("")}$(?![\\s\\S])`,
  );
const semanticPatterns = definitionPaths.semantic_files.map(globPattern);
const jobsDefinitionPatterns = new Map<string, RegExp[]>(
  Object.entries(definitionPaths.jobs_definition_files).map(
    ([root, patterns]) => [root, patterns.map(globPattern)],
  ),
);
const definitionSelected = (path: string) => {
  const [root = "", ...parts] = path.split("/");
  const patterns =
    root === "semantic" ? semanticPatterns : jobsDefinitionPatterns.get(root);
  if (!patterns) return true;
  if (
    root === "semantic" &&
    parts.some(
      (part) =>
        part.startsWith(".") ||
        definitionPaths.semantic_excluded_components.includes(part),
    )
  )
    return false;
  return (
    patterns.some((pattern) => pattern.test(parts.join("/"))) &&
    !parts
      .slice(0, -1)
      .some((_, index) =>
        patterns.some((pattern) =>
          pattern.test(parts.slice(0, index + 1).join("/")),
        ),
      )
  );
};
/** Canonical git blob inventory; consumers compute this from their immutable deployment too. */
export function definitionDigest(tree: readonly ReviewTreeEntry[]): string {
  if (!tree.every(definitionRootValid)) throw new Unverified();
  if (
    tree.some(
      (entry) =>
        definitionCovered(entry.path) && definitionExcluded(entry.path),
    )
  )
    throw new Unverified();
  const entries = tree.filter(
    (entry) => entry.type !== "tree" && definitionCovered(entry.path),
  );
  if (entries.some((entry) => !["100644", "100755"].includes(entry.mode)))
    throw new Unverified();
  return createHash("sha256")
    .update(
      JSON.stringify(
        entries
          .filter((entry) => definitionSelected(entry.path))
          .map((entry) => [entry.path, entry.sha])
          .sort((a, b) =>
            String(a[0]) < String(b[0])
              ? -1
              : String(a[0]) > String(b[0])
                ? 1
                : 0,
          ),
      ),
    )
    .digest("hex");
}
export class Unverified extends Error {}
