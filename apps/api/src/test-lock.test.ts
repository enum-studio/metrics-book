import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tryLock, unlock } from "../test/database.js";

function deadPid(): number {
  const run = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], {
    encoding: "utf8",
  });
  return Number(run.stdout.trim());
}

describe("test lock", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mb-lock-"));
    path = join(dir, "x.lock");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not delete the fresh lock of a waiter that took over first", () => {
    writeFileSync(path, String(deadPid()));
    // Waiter B has read the dead pid; waiter A then takes the lock over.
    let aGotIt = false;
    const bGotIt = tryLock(path, () => {
      tryLock(path);
      aGotIt = tryLock(path);
    });
    expect(bGotIt).toBe(false);
    expect(aGotIt).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(String(process.pid));
  });

  it("frees a dead holder's lock for the next try", () => {
    writeFileSync(path, String(deadPid()));
    expect(tryLock(path)).toBe(false);
    expect(tryLock(path)).toBe(true);
  });

  it("releases only a lock that holds its own pid", () => {
    writeFileSync(path, String(process.pid + 1));
    unlock(path);
    expect(readFileSync(path, "utf8")).toBe(String(process.pid + 1));
    writeFileSync(path, String(process.pid));
    unlock(path);
    expect(existsSync(path)).toBe(false);
  });
});
