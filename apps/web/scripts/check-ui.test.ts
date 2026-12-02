// @vitest-environment node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("loads all static screenshot imports with native Node before showing help", () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./check-ui.ts", import.meta.url)), "--help"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        DOCKER_HOST: "unix:///nonexistent/metrics-book-docker.sock",
        DOCKER_CONTEXT: "",
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("usage: check:ui");
});
