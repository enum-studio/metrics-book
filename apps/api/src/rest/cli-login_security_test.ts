import { type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import pg from "pg";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  approveLogin,
  approve,
  launch,
  keyPair,
  expireLocal,
  credentialState,
  expireApprovingSession,
  revokeIdentityKey,
  lastPythonHome,
  startCliStack,
  type CliIdentity,
  type CliStack,
} from "../../test/cli/cli-stack.js";

import { roleUrl } from "../../test/database.js";
import { waitForFileContents } from "../../test/wait-for-file.js";

let stack: CliStack;
const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
beforeAll(async () => {
  stack = await startCliStack();
});
beforeEach(async () => {
  await stack.freshServiceAccounts();
});
afterAll(async () => {
  await stack.close();
  await pool.end();
});
const loginShape = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_at: z.number(),
});
async function stored(identity: CliIdentity) {
  const state = await credentialState(identity);
  const parsed = z.record(z.string(), loginShape).safeParse(state.logins);
  const login = parsed.success ? parsed.data[stack.baseUrl] : undefined;
  if (login === undefined) throw new Error("synthetic device login missing");
  return login;
}
function noSecrets(
  output: string,
  values: readonly string[],
  allowBearer = false,
) {
  if (
    values.some((value) => output.includes(value)) ||
    (!allowBearer &&
      (output.match(/[A-Za-z0-9_-]{43,}/g) ?? []).some(
        (value) => /[A-Z]/.test(value) && /[a-z]/.test(value),
      )) ||
    (!allowBearer &&
      /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|mb_sk_[A-Za-z0-9_-]{43}/.test(
        output,
      ))
  )
    throw new Error("CLI output contained a synthetic credential");
}
it.each([["login"], ["auth", "login"]])(
  "completes_device_login_without_a_prompt (%j)",
  async (...command) => {
    const result = await approveLogin(stack, "viewer", [...command, "--json"]);
    noSecrets(result.stdout + result.stderr, []);
    if (result.exitCode !== 0) throw new Error("device login refused");
    const identity = {
      home: lastPythonHome(stack),
      environment: {},
      account: null,
    };
    const login = await stored(identity);
    noSecrets(result.stdout + result.stderr, [
      login.access_token,
      login.refresh_token,
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.document).toMatchObject({
      command: command.join(" "),
      ok: true,
    });
    expect(result.stderr).toMatch(
      /^Code: [A-Z-]+\nURL: http:\/\/127\.0\.0\.1:\d+\/device\n$/,
    );
    expect((await stat(join(identity.home, ".config/mb"))).mode & 0o777).toBe(
      0o700,
    );
    expect(
      (await stat(join(identity.home, ".config/mb/credentials.json"))).mode &
        0o777,
    ).toBe(0o600);
    const before = (await stack.auditRows()).length;
    const read = await stack.run(["metric", stack.metric, "--json"], identity);
    expect(read.exitCode).toBe(0);
    noSecrets(read.stdout + read.stderr, [
      login.access_token,
      login.refresh_token,
    ]);
    expect((await stack.auditRows()).slice(before)).toMatchObject([
      {
        action: "describe",
        resource_id: stack.node,
        decision: "allow",
        status: "ok",
      },
    ]);
  },
  20_000,
);

async function audits(
  before: number,
  expected: [string, string, string, string][],
) {
  expect(
    (await stack.auditRows())
      .slice(before)
      .map((row) => [row.action, row.resource_id, row.decision, row.status]),
  ).toEqual(expected);
}
async function noStoredLogin(identity: CliIdentity) {
  const logins = z
    .record(z.string(), z.unknown())
    .safeParse((await credentialState(identity)).logins);
  if (!logins.success || Object.keys(logins.data).length)
    throw new Error("stored device login was not removed");
}
function refused(document: unknown, code: string) {
  noSecrets(JSON.stringify(document), []);
  expect(
    z
      .object({
        ok: z.literal(false),
        refusals: z.tuple([z.object({ code: z.literal(code) })]),
      })
      .safeParse(document).success,
  ).toBe(true);
}
it.each(["device", "api_key", "key_pair"])(
  "verifies online status and explicit token output for %s",
  async (source) => {
    const identity =
      source === "device"
        ? await stack.deviceIdentity("viewer")
        : source === "api_key"
          ? await stack.apiKey("viewer")
          : await keyPair(stack);
    const inventory = source === "device" ? await stored(identity) : null;
    const before = (await stack.auditRows()).length;
    const status = await stack.run(["auth", "status", "--json"], identity);
    noSecrets(status.stdout + status.stderr, [
      ...Object.values(identity.environment),
      ...(inventory === null
        ? []
        : [inventory.access_token, inventory.refresh_token]),
    ]);
    expect(status.exitCode).toBe(0);
    expect(status.document).toMatchObject({
      command: "auth status",
      data: { origin: stack.baseUrl, source, verified: true },
    });
    expect(status.document?.data).not.toHaveProperty("reports");
    expect(status.document?.data).not.toHaveProperty("roles");
    await audits(before, [["view", "reports", "allow", "ok"]]);
    if (source === "device") await expireLocal(stack, identity);
    const prior = source === "device" ? await stored(identity) : null;
    const text = await stack.run(["auth", "token"], identity);
    const json = await stack.run(["auth", "token", "--json"], identity);
    const data = z
      .strictObject({
        token: z.string().min(1),
        source: z.string(),
        origin: z.string(),
      })
      .safeParse(json.document?.data);
    if (!data.success) throw new Error("explicit token result is malformed");
    noSecrets(
      JSON.stringify({
        ...json.document,
        data: { ...data.data, token: "[redacted]" },
      }),
      [],
    );
    expect(text.exitCode).toBe(0);
    expect(json.exitCode).toBe(0);
    if (text.stderr || json.stderr)
      throw new Error("explicit token emitted unexpected stderr");
    expect(data.data.source === source).toBe(true);
    expect(data.data.origin === stack.baseUrl).toBe(true);
    if (source !== "key_pair" && text.stdout !== data.data.token + "\n")
      throw new Error("token text and JSON disagree");
    noSecrets(status.stdout + status.stderr, [data.data.token]);
    if (prior !== null) {
      const current = await stored(identity);
      if (current.refresh_token === prior.refresh_token)
        throw new Error("explicit token did not rotate the expired login");
      noSecrets(
        text.stdout + json.stdout,
        [prior.refresh_token, current.refresh_token],
        true,
      );
    }
    await audits(before, [["view", "reports", "allow", "ok"]]);
    if (
      source !== "api_key" &&
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\n$/.test(text.stdout)
    )
      throw new Error("explicit token text contains more than a bearer");
    for (const bearer of [text.stdout.trim(), data.data.token]) {
      const probe = await fetch(`${stack.baseUrl}/api/v1/reports`, {
        headers: { authorization: `Bearer ${bearer}` },
      });
      expect(probe.status).toBe(200);
    }
    const expected: [string, string, string, string][] = Array.from(
      { length: 3 },
      () => ["view", "reports", "allow", "ok"],
    );
    await audits(before, expected);
    if (source === "key_pair") {
      await pool.query(
        "update service_account_key set revoked_at = now() where client_id = $1 and revoked_at is null",
        [identity.environment["MB_CLIENT_ID"]],
      );
      for (const command of ["status", "token"])
        refused(
          (await stack.run(["auth", command, "--json"], identity)).document,
          "remote.refused",
        );
      await audits(before, expected);
    }
  },
  20_000,
);

it("refreshes status, honors environment precedence, and logs out locally", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const previous = await stored(identity);
  await expireLocal(stack, identity);
  let before = (await stack.auditRows()).length;
  const status = await stack.run(["auth", "status", "--json"], identity);
  expect(status.exitCode).toBe(0);
  const current = await stored(identity);
  if (current.refresh_token === previous.refresh_token)
    throw new Error("online status did not rotate the login");
  noSecrets(status.stdout + status.stderr, [
    previous.access_token,
    previous.refresh_token,
    current.access_token,
    current.refresh_token,
  ]);
  await audits(before, [["view", "reports", "allow", "ok"]]);
  const apiKey = await stack.apiKey("viewer");
  identity.environment = apiKey.environment;
  before = (await stack.auditRows()).length;
  const selected = await stack.run(["auth", "status", "--json"], identity);
  noSecrets(selected.stdout + selected.stderr, [
    current.access_token,
    current.refresh_token,
    ...Object.values(apiKey.environment),
  ]);
  expect(selected.document).toMatchObject({ data: { source: "api_key" } });
  await audits(before, [["view", "reports", "allow", "ok"]]);
  before = (await stack.auditRows()).length;
  const logout = await stack.run(["auth", "logout", "--json"], identity);
  noSecrets(logout.stdout + logout.stderr, [
    current.access_token,
    current.refresh_token,
    ...Object.values(apiKey.environment),
  ]);
  expect(logout.document).toMatchObject({ ok: true });
  expect(logout.stdout).toContain("MB_API_KEY");
  await noStoredLogin(identity);
  identity.environment = {};
  refused(
    (await stack.run(["auth", "token", "--json"], identity)).document,
    "auth.missing",
  );
  refused(
    (await stack.run(["auth", "logout", "--json"], identity)).document,
    "auth.missing",
  );
  expect(
    (
      await pool.query("select 1 from oauth_refresh_token where token = $1", [
        createHash("sha256").update(current.refresh_token).digest("base64url"),
      ])
    ).rowCount,
  ).toBe(1);
  await audits(before, []);
});

it("refuses revoked keys and expired approving sessions without a data audit", async () => {
  const key = await stack.apiKey("viewer");
  await revokeIdentityKey(stack, key);
  let before = (await stack.auditRows()).length;
  const revoked = await stack.run(["auth", "status", "--json"], key);
  refused(revoked.document, "remote.unauthenticated");
  noSecrets(revoked.stdout + revoked.stderr, Object.values(key.environment));
  await audits(before, []);
  const identity = await stack.deviceIdentity("viewer");
  const login = await stored(identity);
  await expireApprovingSession(stack, identity);
  before = (await stack.auditRows()).length;
  refused(
    (await stack.run(["auth", "status", "--json"], identity)).document,
    "remote.unauthenticated",
  );
  await expireLocal(stack, identity);
  const expired = await stack.run(["auth", "token", "--json"], identity);
  refused(expired.document, "auth.expired");
  noSecrets(expired.stdout + expired.stderr, [
    login.access_token,
    login.refresh_token,
  ]);
  await noStoredLogin(identity);
  await audits(before, []);
});

it("ends status and refresh after an admin revokes the connection with two audit rows", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const login = await stored(identity);
  const found = await pool.query<{ id: string }>(
    "select 'cli_' || left(encode(sha256(convert_to(user_id || ':' || session_id, 'UTF8')), 'hex'), 32) as id from oauth_refresh_token where token = $1",
    [createHash("sha256").update(login.refresh_token).digest("base64url")],
  );
  const id = found.rows[0]?.id;
  if (id === undefined) throw new Error("fixture connection is missing");
  const adminIdentity = await stack.deviceIdentity("admin");
  const admin = await stored(adminIdentity);
  let before = (await stack.auditRows()).length;
  const denied = await fetch(
    `${stack.baseUrl}/api/v1/admin/connections/${id}`,
    {
      method: "DELETE",
      headers: { authorization: `Bearer ${admin.access_token}` },
    },
  );
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: "access.scope_required" });
  await audits(before, [
    ["revoke_connection", `connection:${id}`, "deny", "access.scope_required"],
  ]);
  expect(
    (await stack.run(["auth", "status", "--json"], identity)).exitCode,
  ).toBe(0);
  await expireLocal(stack, identity);
  expect(
    (await stack.run(["auth", "token", "--json"], identity)).exitCode,
  ).toBe(0);
  const granted = await approveLogin(
    stack,
    "admin",
    ["login", "--scopes", "access:write", "--json"],
    adminIdentity,
  );
  expect(granted.exitCode).toBe(0);
  const grants = z
    .record(z.string(), z.object({ access_token: z.string() }))
    .parse(
      JSON.parse(
        await readFile(
          join(adminIdentity.home, ".config/mb/access-write.json"),
          "utf8",
        ),
      ),
    );
  const write = grants[stack.baseUrl];
  if (write === undefined)
    throw new Error("synthetic access write grant missing");
  before = (await stack.auditRows()).length;
  const revoke = await fetch(
    `${stack.baseUrl}/api/v1/admin/connections/${id}`,
    {
      method: "DELETE",
      headers: { authorization: `Bearer ${write.access_token}` },
    },
  );
  expect(revoke.status).toBe(200);
  refused(
    (await stack.run(["auth", "status", "--json"], identity)).document,
    "remote.unauthenticated",
  );
  await expireLocal(stack, identity);
  refused(
    (await stack.run(["auth", "status", "--json"], identity)).document,
    "auth.expired",
  );
  await audits(before, [
    ["revoke_connection", `connection:${id}`, "allow", "decided"],
    ["revoke_connection", `connection:${id}`, "allow", "ok"],
  ]);
});

async function pending(
  identity: CliIdentity,
  action: (code: string, child: ChildProcess) => Promise<void>,
  seam = "",
  alias = false,
) {
  const ready = join(identity.home, "approval-ready");
  await writeFile(
    join(identity.home, "sitecustomize.py"),
    `
import os, time
from metrics_book.remote import device
poll = device.poll_login
elapsed = 0.0
def clock():
    return elapsed
def sleep(seconds):
    global elapsed
    while not os.path.exists(${JSON.stringify(ready)}):
        time.sleep(0.01)
    elapsed += seconds
def injected_poll(*args, **kwargs):
    return poll(*args, **kwargs, clock=clock, sleep=sleep)
device.poll_login = injected_poll
${seam}`,
    { mode: 0o600 },
  );
  identity.environment["PYTHONPATH"] = identity.home;
  const { promise: code, resolve } = Promise.withResolvers<string>();
  const { child, done } = launch(
    stack,
    [
      ...(alias ? ["auth", "login"] : ["login"]),
      "--url",
      stack.baseUrl,
      "--web",
      "--json",
    ],
    identity,
    (stderr) => {
      const matched = /^Code: ([A-Z0-9-]+)\n/m.exec(stderr)?.[1];
      if (matched !== undefined) resolve(matched);
    },
  );
  const timer = setTimeout(() => child.kill(), 20_000);
  let announced: string | undefined;
  try {
    announced = await Promise.race([
      code,
      done.then(() => {
        throw new Error("login ended without announcing approval");
      }),
    ]);
    await action(announced, child);
    await writeFile(ready, "1");
    const result = await done;
    expect(result.stderr).not.toContain("Error in sitecustomize");
    const current = await stored(identity);
    noSecrets(result.stdout + result.stderr, [
      current.access_token,
      current.refresh_token,
    ]);
    if (result.document === null)
      throw new Error("login did not return one result document");
    return { ...result, exit: result.exitCode };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) {
      child.kill();
      await done;
    }
    if (announced !== undefined)
      await pool.query("delete from device_code where user_code = $1", [
        announced,
      ]);
  }
}
it.each([
  "deny",
  "alias-deny",
  "expire",
  "invalid",
  "cancel",
  "replace",
  "approve",
  "bound",
])(
  "preserves or reports stored authentication after %s",
  async (mode) => {
    const identity = await stack.deviceIdentity("viewer");
    const old = await stored(identity);
    const path = join(identity.home, ".config/mb/credentials.json");
    const beforeFile = await readFile(path, "utf8");
    const bin = join(identity.home, "bin");
    await mkdir(bin);
    const browser = join(
      bin,
      process.platform === "darwin" ? "open" : "xdg-open",
    );
    await writeFile(
      browser,
      '#!/bin/sh\nprintf "opener noise\\n"\nprintf "%s\\n" "$1" > "$HOME/opened-url"\n',
      { mode: 0o700 },
    );
    identity.environment = {
      BROWSER: browser + " %s",
      PATH: bin + ":" + String(process.env["PATH"]),
      // On Linux the CLI opens a browser only with a display, so give it one.
      ...(process.platform === "linux" ? { DISPLAY: ":0" } : {}),
      ...(mode === "bound" ? { MB_URL: "https://a.example" } : {}),
      MB_API_KEY: "mb_sk_" + randomBytes(32).toString("base64url"),
    };
    const before = (await stack.auditRows()).length;
    // The person's answer on the device page, and nothing where they gave none.
    const answered: [string, string, string, string][] = mode.endsWith("deny")
      ? [["approve_connection", "mb-cli", "deny", "decided"]]
      : ["replace", "approve", "bound"].includes(mode)
        ? [["approve_connection", "mb-cli", "allow", "decided"]]
        : [];
    const seam =
      mode === "replace"
        ? "from metrics_book.remote import store\nreplace = store.os.replace\ndef interrupt(*a, **k):\n    replace(*a, **k)\n    raise KeyboardInterrupt\nstore.os.replace = interrupt\n"
        : "";
    const result = await pending(
      identity,
      async (code, child) => {
        if (
          mode.endsWith("deny") ||
          mode === "replace" ||
          mode === "approve" ||
          mode === "bound"
        )
          await approve(
            stack,
            "viewer",
            code,
            mode.endsWith("deny") ? "deny" : "approve",
            // Browser admission precedes this measured device-login operation.
            identity,
          );
        else if (mode === "cancel") child.kill("SIGINT");
        else if (mode === "expire")
          await pool.query(
            "update device_code set expires_at = now() - interval '1 second' where user_code = $1",
            [code],
          );
        else
          await pool.query("delete from device_code where user_code = $1", [
            code,
          ]);
      },
      seam,
      mode === "alias-deny",
    );
    expect(result.document).toHaveProperty(
      "command",
      mode === "alias-deny" ? "auth login" : "login",
    );
    if (mode === "approve" || mode === "bound") {
      expect(result.exit).toBe(0);
      expect(result.document).toMatchObject({ data: { source: "device" } });
      expect(result.stdout).toContain("MB_API_KEY");
      if (mode === "bound") {
        expect(result.stdout).toContain("bound to https://a.example");
        expect(result.stdout).toContain(stack.baseUrl + " refuse");
        expect(result.stdout).toContain("unset MB_API_KEY");
      }
      const current = await stored(identity);
      noSecrets(result.stdout + result.stderr, [
        old.access_token,
        old.refresh_token,
        current.access_token,
        current.refresh_token,
        identity.environment["MB_API_KEY"] ?? "missing",
      ]);
      await waitForFileContents(
        join(identity.home, "opened-url"),
        stack.baseUrl + "/device\n",
        20_000,
      );
      expect(
        (await readFile(join(identity.home, "opened-url"), "utf8")) ===
          stack.baseUrl + "/device\n",
      ).toBe(true);
      await audits(before, answered);
      return;
    }
    expect(result.exit).toBe(1);
    refused(
      result.document,
      mode === "expire"
        ? "auth.timeout"
        : mode === "invalid"
          ? "auth.expired"
          : mode === "cancel" || mode === "replace"
            ? "auth.interrupted"
            : "auth.denied",
    );
    if (mode === "replace") {
      expect(result.document).toMatchObject({
        new_login_stored: true,
        data: { origin: stack.baseUrl, source: "device", storage_path: path },
      });
      expect(result.stdout).not.toContain("previous login is preserved");
      expect(result.stdout).toContain("The new device login is stored.");
      const current = await stored(identity);
      if (current.refresh_token === old.refresh_token)
        throw new Error("interrupted replacement did not reach disk");
      noSecrets(result.stdout + result.stderr, [
        current.access_token,
        current.refresh_token,
      ]);
    } else if ((await readFile(path, "utf8")) !== beforeFile)
      throw new Error("unsuccessful login replaced the prior credential");
    if (mode !== "cancel") {
      await waitForFileContents(
        join(identity.home, "opened-url"),
        stack.baseUrl + "/device\n",
        20_000,
      );
      expect(
        (await readFile(join(identity.home, "opened-url"), "utf8")) ===
          stack.baseUrl + "/device\n",
      ).toBe(true);
    }
    noSecrets(result.stdout + result.stderr, [
      old.access_token,
      old.refresh_token,
    ]);
    await audits(before, answered);
  },
  25_000,
);

it("refuses status when its credential probe cannot reach the deployment", async () => {
  const identity = await stack.apiKey("viewer");
  identity.environment["MB_URL"] = "http://127.0.0.1:1";
  const before = (await stack.auditRows()).length;
  const result = await stack.run(["auth", "status", "--json"], identity);
  noSecrets(
    result.stdout + result.stderr,
    Object.values(identity.environment).filter(
      (value) => value !== "http://127.0.0.1:1",
    ),
  );
  refused(result.document, "remote.network");
  await audits(before, []);
});

it("gives the next case a fresh live account after revocation", async () => {
  const previous = await stack.apiKey("viewer");
  await revokeIdentityKey(stack, previous);
  await stack.freshServiceAccounts();
  const current = await stack.apiKey("viewer");
  expect(current.account).not.toBe(previous.account);
  const oldStatus = await stack.run(["auth", "status", "--json"], previous);
  expect(oldStatus.exitCode).toBe(1);
  const newStatus = await stack.run(["auth", "status", "--json"], current);
  expect(newStatus.exitCode).toBe(0);
});
