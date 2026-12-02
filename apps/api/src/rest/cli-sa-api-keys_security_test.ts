import { readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { accessWriteIdentity } from "../../test/cli/cli-stack.js";
import {
  audit,
  exists,
  metadata,
  pool,
  recoveryTests,
  RECOVERY_MODES,
  restartStack,
  stack,
  stackPerFile,
} from "../../test/cli/sa-api-keys.js";

stackPerFile();
it("creates_a_key_into_a_private_file_without_echoing_it", async () => {
  const account = await stack.apiKey("viewer");
  const name = z.string().parse(account.account);
  const admin = await accessWriteIdentity(stack);
  const path = join(admin.home, "private", "api-token");
  await stack.pinClientAddress(admin, "10.24.1.7");
  const dryBefore = await stack.auditRows();
  for (const command of ["create", "revoke"]) {
    const flags =
      command === "create"
        ? ["--output", path]
        : ["--id", "8cb8f693-8081-4caf-98cc-422f8b133a70"];
    const preview = await stack.run(
      ["sa", "api-key", command, name, ...flags, "--dry-run", "--json"],
      admin,
    );
    expect(preview.document?.authorization_checked).toBe(false);
    expect(preview.document?.dry_run).toBe(true);
  }
  expect(await stack.auditRows()).toEqual(dryBefore);
  expect(stack.pinnedRequestCounts(admin)).toEqual({
    tokenEndpoint: 0,
    resource: 0,
  });
  expect(await exists(path)).toBe(false);
  const before = (await stack.auditRows()).length;
  const created = await stack.run(
    ["sa", "api-key", "create", name, "--output", path, "--json"],
    admin,
  );
  expect(created.exitCode).toBe(0);
  const data = metadata.parse(created.document?.data);
  expect(data.output_file).toBe(path);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(join(admin.home, "private"))).mode & 0o777).toBe(0o700);
  await audit(before, "create_service_account_api_key", name, [
    "decided",
    "ok",
  ]);
  const saved = await readFile(path, "utf8");
  const key = saved.trimEnd();
  expect(saved === key + "\n").toBe(true);
  expect((created.stdout + created.stderr).includes(key)).toBe(false);
  const rows = await pool.query(
    "select * from service_account_api_key where id = $1",
    [data.id],
  );
  expect(JSON.stringify(rows.rows).includes(key)).toBe(false);
  const lifetime = await pool.query<{ days: string }>(
    "select extract(epoch from expires_at - created_at) / 86400 as days from service_account_api_key where id = $1",
    [data.id],
  );
  expect(Number(lifetime.rows[0]?.days)).toBe(90);
  expect(JSON.stringify(await stack.auditRows()).includes(key)).toBe(false);
  expect(
    (
      await readFile(join(admin.home, ".config/mb/credentials.json"), "utf8")
    ).includes(key),
  ).toBe(false);
  const request = () =>
    fetch(`${stack.baseUrl}/api/v1/metrics/${stack.metric}`, {
      headers: { authorization: `Bearer ${key}` },
    });
  const readBefore = (await stack.auditRows()).length;
  expect((await request()).status).toBe(200);
  expect(
    (await stack.auditRows())
      .slice(readBefore)
      .map((row) => [row.action, row.resource_id, row.decision, row.status]),
  ).toEqual([["describe", `metric:${stack.metric}`, "allow", "ok"]]);
  const revokeBefore = (await stack.auditRows()).length;
  const revoked = await stack.run(
    ["sa", "api-key", "revoke", name, "--id", data.id, "--json"],
    admin,
  );
  expect(revoked.exitCode).toBe(0);
  await audit(revokeBefore, "revoke_service_account_api_key", name, [
    "decided",
    "ok",
  ]);
  expect((await request()).status).toBe(401);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it("preserves server expiry, declaration, capacity and authorization decisions", async () => {
  await restartStack({ max_key_age_days: 7 });
  const viewer = await stack.apiKey("viewer");
  const serviceAdmin = await stack.apiKey("admin");
  const name = z.string().parse(viewer.account);
  const adminName = z.string().parse(serviceAdmin.account);
  const admin = await accessWriteIdentity(stack);
  const path = join(admin.home, "token");
  for (const identity of [
    await accessWriteIdentity(stack, "viewer"),
    viewer,
    serviceAdmin,
  ]) {
    for (const command of ["create", "revoke"]) {
      const before = (await stack.auditRows()).length;
      const output = join(identity.home, "token");
      const flags =
        command === "create"
          ? ["--output", output]
          : ["--id", "8cb8f693-8081-4caf-98cc-422f8b133a70"];
      const result = await stack.run(
        ["sa", "api-key", command, name, ...flags, "--json"],
        identity,
      );
      expect(result.document?.http_status).toBe(403);
      expect(await exists(output)).toBe(false);
      await audit(
        before,
        `${command}_service_account_api_key`,
        name,
        ["forbidden"],
        "deny",
      );
    }
  }
  for (const [account, days, status] of [
    ["missing_account", "2", "service_account_not_found"],
    [name, "8", "expiry_too_long"],
    [name, "2", "ok"],
    [name, "1", "too_many_live_keys"],
    [adminName, "default", "ok"],
  ]) {
    if (account === undefined || days === undefined || status === undefined)
      throw new Error("missing case");
    const before = (await stack.auditRows()).length;
    const result = await stack.run(
      [
        "sa",
        "api-key",
        "create",
        account,
        "--output",
        path,
        ...(days === "default" ? [] : ["--expires-in-days", days]),
        "--json",
      ],
      admin,
    );
    await audit(before, "create_service_account_api_key", account, [
      "decided",
      status,
    ]);
    if (status === "ok") {
      const data = metadata.parse(result.document?.data);
      const rows = await pool.query<{ days: number }>(
        "select extract(epoch from expires_at - created_at) / 86400 as days from service_account_api_key where id = $1",
        [data.id],
      );
      expect(Number(rows.rows[0]?.days)).toBe(days === "default" ? 7 : 2);
      await unlink(path);
    } else {
      expect(result.document?.api_error).toBe(status);
      expect(await exists(path)).toBe(false);
      if (status === "expiry_too_long")
        expect(JSON.stringify(result.document)).toContain(
          "expires_in_days 8 is over 7; use 7 or less.",
        );
    }
  }
});

it("leaves credential kinds to the declaration", async () => {
  await restartStack({ credential_kinds: ["key_pair"] });
  const admin = await accessWriteIdentity(stack);
  const rows = await pool.query<{ name: string }>(
    "select substring(client_id from 4) as name from oauth_client_resource where resource_id = $1 and client_id like 'sa:%'",
    [`${stack.baseUrl}/api/v1`],
  );
  const name = rows.rows[0]?.name;
  if (name === undefined) throw new Error("fixture declaration missing");
  const path = join(admin.home, "token");
  const before = (await stack.auditRows()).length;
  const result = await stack.run(
    ["sa", "api-key", "create", name, "--output", path, "--json"],
    admin,
  );
  expect(result.document?.api_error).toBe("api_key_not_allowed");
  expect(await exists(path)).toBe(false);
  await audit(before, "create_service_account_api_key", name, [
    "decided",
    "api_key_not_allowed",
  ]);
});

recoveryTests(RECOVERY_MODES.slice(0, 7));
