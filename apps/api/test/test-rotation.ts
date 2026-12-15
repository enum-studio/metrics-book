import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gitEnvironment } from "./git-environment.js";

export function rotationCases(
  cases: readonly string[],
  window: number,
  inputPaths: readonly string[],
  root = fileURLToPath(new URL("../../../", import.meta.url)),
): [string, string][] {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: gitEnvironment(root),
      encoding: "utf8",
    }).trim();
  if (
    !Number.isSafeInteger(window) ||
    window < 1 ||
    !cases.length ||
    !inputPaths.length
  )
    throw new Error("Rotation needs cases, input paths and a positive window");
  if (new Set(cases).size !== cases.length)
    throw new Error("Rotation needs unique case names");
  const seed = Number(
    process.env.MB_TEST_ROTATION_SEED ?? git("rev-list", "--count", "HEAD"),
  );
  if (!Number.isSafeInteger(seed) || seed < 0)
    throw new Error("MB_TEST_ROTATION_SEED must be a nonnegative commit count");
  const label = `MB_TEST_ROTATION_SEED=${String(seed)}`;
  console.log(label);
  const base = process.env.MB_TEST_ROTATION_BASE ?? changeBase(git);
  const paths = ["--", ...inputPaths];
  const changed = git("diff", "--name-only", "--no-renames", base, ...paths);
  const untracked = git("ls-files", "--others", "--exclude-standard", ...paths);
  const ordered = cases.toSorted();
  const full = process.env.MB_TEST_ROTATION === "all" || changed || untracked;
  const start = (seed * window) % ordered.length;
  const selected =
    full || window >= ordered.length
      ? ordered
      : [...ordered, ...ordered].slice(start, start + window);
  return selected.map((value) => [`${value}-${label}`, value]);
}

const baseRefs = ["refs/heads/main", "refs/remotes/origin/main"];

// The same base as change_base in apps/cli/src/metrics_book/checks/changes.py:
// the checkout's refs/worktree/changes-base when the merge gate sets it, else
// the merge base with main or origin/main, whichever is closer, on a branch,
// and at a detached HEAD that either already holds, the merge base of its
// parents.
export function changeBase(git: (...args: string[]) => string): string {
  if (git("for-each-ref", "--format=%(refname)", "refs/worktree/changes-base"))
    return git("rev-parse", "--verify", "refs/worktree/changes-base^{commit}");
  const onMain =
    !git("branch", "--show-current") &&
    git("for-each-ref", "--contains=HEAD", "--format=%(refname)", ...baseRefs);
  if (!onMain) {
    const known = git("for-each-ref", "--format=%(refname)", ...baseRefs);
    return git("merge-base", "HEAD", ...(known || "main").split("\n"));
  }
  const parents = git("rev-list", "--parents", "--max-count=1", "HEAD")
    .split(" ")
    .slice(1);
  if (parents.length) return git("merge-base", "--octopus", ...parents);
  if (git("rev-parse", "--is-shallow-repository") === "true")
    throw new Error(
      "HEAD's parents are missing from this shallow checkout; fetch the " +
        "history or point refs/worktree/changes-base at the commit to compare with",
    );
  return git("hash-object", "-t", "tree", "/dev/null");
}
