// @vitest-environment node
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { gitEnvironment } from "../../api/test/git-environment.js";
import { changeBase, rotationCases } from "../../api/test/test-rotation.js";

let root: string;
const CASES = ["e", "c", "a", "d", "b"];
const select = () => rotationCases(CASES, 2, ["input/**"], root);
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: root,
    env: gitEnvironment(root),
    encoding: "utf8",
  }).trim();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mb-rotation-"));
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(root, "input"));
  writeFileSync(join(root, "input/file"), "before");
  git("add", ".");
  git("commit", "--quiet", "-m", "start");
  vi.stubEnv("MB_TEST_ROTATION", undefined);
  vi.stubEnv("MB_TEST_ROTATION_SEED", undefined);
  vi.stubEnv("MB_TEST_ROTATION_BASE", undefined);
});
afterEach(() => {
  rmSync(root, { recursive: true });
  vi.unstubAllEnvs();
});

test("git helper ignores an inherited repository", () => {
  const scratch = root;
  const files = [".git/config", ".git/HEAD", ".git/refs/heads/main"];
  const before = files.map((file) => readFileSync(join(scratch, file)));
  mkdirSync(join(scratch, "project"));
  try {
    for (const [name, value] of Object.entries({
      GIT_DIR: join(scratch, ".git"),
      GIT_WORK_TREE: scratch,
      GIT_INDEX_FILE: join(scratch, ".git/index"),
      GIT_COMMON_DIR: join(scratch, ".git"),
    }))
      vi.stubEnv(name, value);
    root = join(scratch, "project");
    git("init", "--quiet");
    git("config", "user.name", "Project owner");
    git("config", "user.email", "test@example.com");
    git(
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "project",
    );
    vi.stubEnv("MB_TEST_ROTATION_BASE", git("rev-parse", "HEAD"));
    expect(select()).toHaveLength(2);
    expect(files.map((file) => readFileSync(join(scratch, file)))).toEqual(
      before,
    );
    expect(existsSync(join(root, ".git"))).toBe(true);
  } finally {
    root = scratch;
  }
});

test("covers consecutive counts in stable order and labels the seed", () => {
  expect(() => rotationCases(["a", "a"], 1, ["input"], root)).toThrow(
    "unique case names",
  );
  expect(select().map((row) => row[1])).toEqual(["c", "d"]);
  const seen = new Set<string>();
  for (let seed = 7; seed < 10; seed++) {
    vi.stubEnv("MB_TEST_ROTATION_SEED", String(seed));
    const rows = select();
    const reversed = CASES.toReversed();
    expect(rows).toEqual(rotationCases(reversed, 2, ["input/**"], root));
    for (const [label, value] of rows) {
      expect(label).toContain(`MB_TEST_ROTATION_SEED=${String(seed)}`);
      seen.add(value);
    }
  }
  expect(seen).toEqual(new Set(CASES));
  vi.stubEnv("MB_TEST_ROTATION", "all");
  expect(select().map((row) => row[1])).toEqual(CASES.toSorted());
});

test.each(["input/file", "input/new"])("%s triggers full", (name) => {
  vi.stubEnv("MB_TEST_ROTATION_SEED", "0");
  git("switch", "--quiet", "-c", "task");
  writeFileSync(join(root, "input/file"), "branch");
  git("commit", "--quiet", "-am", "branch");
  expect(select()).toHaveLength(5);
  vi.stubEnv("MB_TEST_ROTATION_BASE", git("rev-parse", "HEAD"));
  expect(select()).toHaveLength(2);
  writeFileSync(join(root, name), "changed");
  expect(select()).toHaveLength(5);
  git("add", ".");
  git("commit", "--quiet", "-m", "input");
  expect(select()).toHaveLength(5);
});

test("a detached run at a main merge rotates unless it landed inputs", () => {
  vi.stubEnv("MB_TEST_ROTATION_SEED", "0");
  for (const [name, full] of [
    ["other", false],
    ["input/file", true],
  ] as const) {
    git("switch", "--quiet", "-c", `task-${String(full)}`);
    writeFileSync(join(root, name), `task ${String(full)}`);
    git("add", ".");
    git("commit", "--quiet", "-m", "task");
    git("switch", "--quiet", "main");
    git("merge", "--quiet", "--no-ff", "--no-edit", `task-${String(full)}`);
    expect(select()).toHaveLength(2);
    git("switch", "--quiet", "--detach");
    expect(select()).toHaveLength(full ? 5 : 2);
    git("switch", "--quiet", "main");
  }
  const tested = git("rev-parse", "HEAD~1");
  git("switch", "--quiet", "-c", "late");
  writeFileSync(join(root, "other"), "late");
  git("commit", "--quiet", "-am", "late");
  git("switch", "--quiet", "main");
  git("merge", "--quiet", "--no-ff", "--no-edit", "late");
  git("switch", "--quiet", "--detach");
  expect(select()).toHaveLength(2);
  git("update-ref", "refs/worktree/changes-base", tested);
  expect(select()).toHaveLength(5);
});

test("the change base follows origin/main, a root commit and a shallow checkout", () => {
  const emptyTree = git("hash-object", "-t", "tree", "/dev/null");
  git("switch", "--quiet", "--detach");
  expect(changeBase(git)).toBe(emptyTree);
  git("switch", "--quiet", "main");
  const start = git("rev-parse", "HEAD");
  writeFileSync(join(root, "input/file"), "earlier");
  git("commit", "--quiet", "-am", "earlier");
  const earlier = git("rev-parse", "HEAD");
  writeFileSync(join(root, "input/file"), "landed");
  git("commit", "--quiet", "-am", "landed");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const clone = join(root, "shallow");
  git("clone", "--quiet", "--depth=1", `file://${root}`, clone);
  const inClone = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: clone,
      env: gitEnvironment(clone),
      encoding: "utf8",
    }).trim();
  inClone("switch", "--quiet", "--detach");
  expect(() => changeBase(inClone)).toThrow("shallow checkout");
  git("switch", "--quiet", "--detach");
  git("branch", "--force", "main", start);
  expect(changeBase(git)).toBe(earlier);
});

test("a branch is measured from the closer of main and origin/main", () => {
  const start = git("rev-parse", "HEAD");
  writeFileSync(join(root, "other"), "landed");
  git("add", ".");
  git("commit", "--quiet", "-m", "landed");
  const landed = git("rev-parse", "HEAD");
  git("switch", "--quiet", "-c", "task");
  writeFileSync(join(root, "input/file"), "task");
  git("commit", "--quiet", "-am", "task");
  expect(changeBase(git)).toBe(landed);
  git("update-ref", "refs/remotes/origin/main", start);
  expect(changeBase(git)).toBe(landed);
  git("update-ref", "refs/remotes/origin/main", landed);
  git("update-ref", "refs/heads/main", start);
  expect(changeBase(git)).toBe(landed);
  git("update-ref", "-d", "refs/heads/main");
  expect(changeBase(git)).toBe(landed);
});
