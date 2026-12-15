import { afterEach, expect, it } from "vitest";
import {
  approveLogin,
  CLI_SECRETS,
  type CliIdentity,
  type CliStack,
  deviceReview,
  startCliStack,
} from "../../test/cli/cli-stack.js";

// The shipped mb against the api: docs/specs/2026-12-15-secrets-screen.md, S9.
let stack: CliStack | undefined;
afterEach(async () => {
  await stack?.close();
});

const rowsOf = async (action: string) =>
  ((await stack?.auditRows()) ?? [])
    .filter((row) => row.action === action)
    .map(({ decision, status, reason }) => [decision, status, reason]);

it("reads the names only after the person grants secrets:read, and the policy still decides", async () => {
  const running = await startCliStack({ access: true });
  stack = running;
  const login = (role: "admin" | "viewer", who: CliIdentity, scope: string) =>
    approveLogin(running, role, ["login", "--scopes", scope, "--json"], who);
  const status = (who: CliIdentity) =>
    running.run(["secrets", "status", "--json"], who);

  // Neither the data login nor an access:write grant is enough.
  const admin = await running.deviceIdentity("admin");
  expect((await login("admin", admin, "access:write")).exitCode).toBe(0);
  const without = await status(admin);
  expect(without.exitCode).toBe(1);
  expect(without.document).toMatchObject({
    refusals: [
      {
        code: "secrets.scope_required",
        suggestion: `mb login --scopes secrets:read --url ${running.baseUrl}`,
      },
    ],
  });

  expect((await login("admin", admin, "secrets:read")).exitCode).toBe(0);
  expect(deviceReview(running)).toContain(
    "It never sees a value or its last characters.",
  );
  const listed = await status(admin);
  // Nothing has reported, which is no failure of the command.
  expect(listed.exitCode).toBe(0);
  expect(listed.document).toMatchObject({
    data: {
      summary: { total: CLI_SECRETS.length },
      secrets: CLI_SECRETS.map(({ name }) => ({ name })),
      not_shown: 0,
    },
  });
  expect(await rowsOf("open_secrets")).toEqual([["allow", "ok", null]]);

  const viewer = await running.deviceIdentity("viewer");
  expect((await login("viewer", viewer, "secrets:read")).exitCode).toBe(0);
  const refused = await status(viewer);
  expect(refused.exitCode).toBe(1);
  for (const { name } of CLI_SECRETS)
    expect(refused.stdout + refused.stderr).not.toContain(name);
  expect(await rowsOf("open_secrets")).toContainEqual([
    "deny",
    "forbidden",
    "policy",
  ]);
});
