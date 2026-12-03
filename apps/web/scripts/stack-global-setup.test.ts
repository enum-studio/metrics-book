// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
  awaitCleanup,
  seedFailure,
  stopSeed,
  withinDeadline,
} from "./stack-global-setup";

const LABEL = "org.metrics-book.web-seed=7d1c";

it("keeps the seed refusal readable without asking Vite to map a startup stack", () => {
  const error = seedFailure("The sample order query returned no row");
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe("The sample order query returned no row");
  expect(error.stack).toBe("Error: The sample order query returned no row");
});

it("stops a seed whose cleanup outlives the deadline and says so", async () => {
  const stop = vi.fn(() => []);
  const never = new Promise<unknown[]>(() => undefined);

  await expect(awaitCleanup(stop, never, 10)).rejects.toThrow(
    "Web seed cleanup did not exit within 0.01 s",
  );
  expect(stop).toHaveBeenCalledOnce();
});

it("accepts a seed that exits cleanly before the deadline", async () => {
  const stop = vi.fn(() => []);

  await awaitCleanup(stop, Promise.resolve([0, null]), 10_000);
  expect(stop).not.toHaveBeenCalled();
});

it("refuses a seed whose cleanup exits with a failure", async () => {
  const stop = vi.fn(() => []);

  await expect(
    awaitCleanup(stop, Promise.resolve([1, null]), 10_000),
  ).rejects.toThrow("Web seed cleanup exited with 1");
  expect(stop).not.toHaveBeenCalled();
});

it("stops a seed whose setup hangs, so it cannot take the check's deadline", async () => {
  const stop = vi.fn(() => []);
  const never = new Promise<string>(() => undefined);

  await expect(
    withinDeadline(never, 10, stop, "Web seed setup did not finish"),
  ).rejects.toThrow("Web seed setup did not finish within 0.01 s");
  expect(stop).toHaveBeenCalledOnce();
});

it("reports what stopping a seed could not do", async () => {
  const never = new Promise<unknown[]>(() => undefined);

  await expect(
    awaitCleanup(() => ["docker: engine unreachable"], never, 10),
  ).rejects.toThrow(
    "Web seed cleanup did not exit within 0.01 s; stopping it failed: docker: engine unreachable",
  );
});

it("kills the seed's whole process group, then removes its labelled containers", () => {
  const kill = vi.fn();
  const docker = vi.fn((args: string[]) =>
    args[0] === "ps" ? "a1b2\nc3d4\n" : "",
  );

  expect(stopSeed(4242, LABEL, { kill, docker })).toEqual([]);
  expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
  expect(docker.mock.calls).toEqual([
    [["ps", "--all", "--quiet", "--filter", `label=${LABEL}`]],
    [["rm", "--force", "--volumes", "a1b2", "c3d4"]],
  ]);
  expect(kill.mock.invocationCallOrder[0]).toBeLessThan(
    docker.mock.invocationCallOrder[0] ?? 0,
  );
});

it("removes nothing when the seed left no container, and accepts a group already gone", () => {
  const kill = vi.fn(() => {
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  const docker = vi.fn(() => "");

  expect(stopSeed(4242, LABEL, { kill, docker })).toEqual([]);
  expect(docker).toHaveBeenCalledOnce();
});

it("still removes the containers when the kill fails, and reports both failures", () => {
  const kill = vi.fn(() => {
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  });
  const docker = vi.fn((args: string[]) => {
    if (args[0] === "rm") throw new Error("rm failed");
    return "a1b2\n";
  });

  expect(stopSeed(4242, LABEL, { kill, docker })).toEqual([
    "kill: kill EPERM",
    "docker: rm failed",
  ]);
  expect(docker).toHaveBeenCalledTimes(2);
});
