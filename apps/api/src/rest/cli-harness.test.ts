import { access, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";
import { z } from "zod";
import { expect, it } from "vitest";
import {
  accessWriteIdentity,
  credentialState,
  expireApprovingSession,
  lastPythonHome,
  oauthIdentity,
  revokeIdentityKey,
  startCliStack,
  withAuditBlocked,
  type CliIdentity,
  type CliStack,
} from "../../test/cli/cli-stack.js";
import { seedCatalog } from "../../test/catalog-fixture.js";
import { roleUrl } from "../../test/database.js";
import { gitEnvironment } from "../../test/git-environment.js";

it("removes the seedCatalog project directory when its fixture closes", async () => {
  const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
  const fixture = await seedCatalog(pool);
  const project = fixture.project;
  try {
    await access(project);
    await fixture.remove();
    await expect(access(project)).rejects.toThrow();
  } finally {
    await fixture.remove();
    await pool.end();
  }
});

it("runs_python_help_without_a_shell", async () => {
  const stack = await startCliStack();
  try {
    const result = await stack.run(["--help", "--json"]);
    expect(result.exitCode).toBe(0);
    const commands = z
      .array(z.object({ name: z.string() }))
      .parse(result.document?.commands);
    const modules = await readdir(
      new URL("../../../cli/src/metrics_book/commands/", import.meta.url),
    );
    expect(
      [...new Set(commands.map((entry) => entry.name.split(" ")[0]))].sort(),
    ).toEqual(
      modules
        .filter((name) => name.endsWith(".py") && name !== "__init__.py")
        .map((name) => name.slice(0, -3).replaceAll("_", "-"))
        .sort(),
    );
  } finally {
    await stack.close();
  }
});

async function bearer(stack: CliStack, identity: CliIdentity): Promise<string> {
  if (identity.environment.MB_API_KEY !== undefined)
    return identity.environment.MB_API_KEY;
  const document = await credentialState(identity);
  const logins = z
    .record(z.string(), z.object({ access_token: z.string() }))
    .safeParse(document.logins);
  if (!logins.success) throw new Error("synthetic logins missing");
  const login = logins.data[stack.baseUrl];
  if (login === undefined) throw new Error("synthetic login missing");
  return login.access_token;
}
function get(stack: CliStack, path: string, token?: string) {
  return fetch(`${stack.baseUrl}/api/v1${path}`, {
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
}

async function installChildProbe(
  identity: CliIdentity,
  mode: "rotation" | "concurrent" | "request",
  origin: string,
) {
  identity.environment = { ...identity.environment, PYTHONPATH: identity.home };
  await writeFile(
    join(identity.home, ".cli-probe-config.json"),
    JSON.stringify({ mode, origin }),
    { mode: 0o600 },
  );
  await writeFile(
    join(identity.home, "sitecustomize.py"),
    `import fcntl, json, os, secrets, time, urllib.error, urllib.request\nfrom pathlib import Path\n\nroot = Path(__file__).parent\nconfig = json.loads((root / ".cli-probe-config.json").read_text())\nhome = Path(os.environ["HOME"])\nstore = home / ".config/mb/credentials.json"\nlock_path = home / ".config/mb/.credentials.lock"\nreport = root / ".cli-child-report.jsonl"\nwith lock_path.open("a+") as lock:\n    os.chmod(lock_path, 0o600)\n    fcntl.flock(lock, fcntl.LOCK_EX)\n    result = {"pid": os.getpid(), "home": str(home), "store": str(store), "lock": str(lock_path), "names": sorted(os.environ)}\n    if config["mode"] == "rotation":\n        state_path = root / ".cli-rotation-state.json"\n        document = json.loads(store.read_text())\n        login = document["logins"][config["origin"]]\n        if state_path.exists():\n            state = json.loads(state_path.read_text())\n            result["rotation_read"] = login["access_token"] == state["rotated"]\n        else:\n            rotated = secrets.token_urlsafe(32)\n            login["access_token"] = rotated\n            login["refresh_token"] = secrets.token_urlsafe(32)\n            store.write_text(json.dumps(document))\n            state_path.write_text(json.dumps({"rotated": rotated}))\n            result["rotation_read"] = None\n    elif config["mode"] == "concurrent":\n        time.sleep(0.1)\n        counter = home / ".cli-lock-counter"\n        value = int(counter.read_text()) if counter.exists() else 0\n        counter.write_text(str(value + 1))\n        result["counter"] = value + 1\n    elif config["mode"] == "request":\n        address = "198.51.100." + str(secrets.randbelow(200) + 1)\n        request = urllib.request.Request(os.environ["MB_URL"] + "/api/auth/oauth2/token", data=b"grant_type=invalid", headers={"Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": address})\n        try:\n            urllib.request.urlopen(request, timeout=10)\n        except urllib.error.HTTPError:\n            pass\n    with report.open("a") as output:\n        output.write(json.dumps(result) + "\\n")\n`,
    { mode: 0o600 },
  );
}

async function childReports(identity: CliIdentity) {
  const lines = (
    await readFile(join(identity.home, ".cli-child-report.jsonl"), "utf8")
  )
    .trim()
    .split("\n");
  return lines.map((line) =>
    z.record(z.string(), z.unknown()).parse(JSON.parse(line)),
  );
}

it("authenticates real HTTP, asks Cerbos and audits allowed catalog reads", async () => {
  const stack = await startCliStack();
  try {
    const key = await stack.apiKey("viewer");
    const token = await bearer(stack, key);
    expect((await get(stack, `/datasets/${stack.sales}`, token)).status).toBe(
      200,
    );
    for (const invalid of [undefined, "mb_sk_invalid"])
      expect(
        (await get(stack, `/datasets/${stack.sales}`, invalid)).status,
      ).toBe(401);
    expect(await stack.auditRows()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decision: "allow",
          action: "describe",
          resource_id: `dataset:${stack.sales}`,
        }),
      ]),
    );
    const identity = await stack.deviceIdentity("sales_viewer");
    const deviceToken = await bearer(stack, identity);
    const hidden = await get(stack, `/datasets/${stack.finance}`, deviceToken);
    const missing = await get(stack, "/datasets/does_not_exist", deviceToken);
    expect(hidden.status).toBe(404);
    expect([hidden.status, await hidden.text()]).toEqual([
      missing.status,
      await missing.text(),
    ]);
    expect(
      (await get(stack, `/datasets/${stack.sales}`, deviceToken)).status,
    ).toBe(200);
    expect(stack.sales).not.toBe(stack.querySales);
    expect(stack.finance).not.toBe(stack.queryFinance);
    expect((await get(stack, `/terms/${stack.term}`, token)).status).toBe(200);
    expect(
      (await get(stack, `/terms/${stack.dimensionTerm}`, token)).status,
    ).toBe(200);
    expect(
      (await get(stack, `/reports/${stack.report}/definition`, token)).status,
    ).toBe(200);
    expect(
      (await get(stack, `/reports/${stack.hiddenReport}`, token)).status,
    ).toBe(404);
    expect((await get(stack, "/query", token)).status).toBe(404);
    expect(
      (await stat(`${identity.home}/.config/mb/credentials.json`)).mode & 0o777,
    ).toBe(0o600);
    const stored = await credentialState(identity);
    const expiry = z
      .record(z.string(), z.object({ expires_at: z.number() }))
      .parse(stored.logins)[stack.baseUrl]?.expires_at;
    expect(expiry).toBeGreaterThan(Date.now() / 1000);
    expect(expiry).toBeLessThan(Date.now() / 1000 + 3601);
    await revokeIdentityKey(stack, key);
    expect((await get(stack, `/datasets/${stack.sales}`, token)).status).toBe(
      401,
    );
    await expireApprovingSession(stack, identity);
    expect(
      (await get(stack, `/datasets/${stack.sales}`, deviceToken)).status,
    ).toBe(401);
  } finally {
    await stack.close();
  }
});

it("isolates origins and homes, and removes only its own credentials and rows", async () => {
  const first = await startCliStack();
  const second = await startCliStack();
  try {
    const one = await first.deviceIdentity("viewer");
    const two = await second.apiKey("viewer");
    const firstToken = await bearer(first, one);
    const secondToken = await bearer(second, two);
    expect(first.baseUrl).not.toBe(second.baseUrl);
    expect(one.home).not.toBe(two.home);
    expect(
      (await get(second, `/datasets/${second.sales}`, firstToken)).status,
    ).toBe(401);
    await first.close();
    expect(
      await access(one.home).then(
        () => false,
        () => true,
      ),
    ).toBe(true);
    expect(
      (await get(second, `/datasets/${second.sales}`, secondToken)).status,
    ).toBe(200);
    expect(
      (await second.auditRows()).some((row) => row.decision === "allow"),
    ).toBe(true);
  } finally {
    await first.close();
    await second.close();
  }
});

it("shares one HOME so a later CLI process reads credential rotation", async () => {
  const stack = await startCliStack();
  const identity = await stack.deviceIdentity("viewer");
  try {
    await installChildProbe(identity, "rotation", stack.baseUrl);
    expect((await stack.run(["--help", "--json"], identity)).exitCode).toBe(0);
    const firstHome = lastPythonHome(stack);
    expect((await stack.run(["--help", "--json"], identity)).exitCode).toBe(0);
    expect(
      (await childReports(identity)).some((row) => row.rotation_read === true),
    ).toBe(true);
    expect(firstHome).toBe(identity.home);
    expect(lastPythonHome(stack)).toBe(identity.home);
    expect((await stat(identity.home)).mode & 0o777).toBe(0o700);
    expect(
      spawnSync("git", ["-C", identity.home, "rev-parse", "--show-toplevel"], {
        env: gitEnvironment(identity.home),
        encoding: "utf8",
      }).status,
    ).not.toBe(0);
  } finally {
    await stack.close();
  }
  await expect(access(identity.home)).rejects.toThrow();
});

const ALLOWED_ENVIRONMENT = new Set([
  "HOME",
  "LANG",
  "LC_ALL",
  // Python sets it itself when no locale is inherited (PEP 538).
  "LC_CTYPE",
  "MB_URL",
  "PATH",
  "PYTHONPATH",
  "TZ",
  "UV",
  "UV_PYTHON",
  "UV_PYTHON_INSTALL_DIR",
  "UV_RUN_RECURSION_DEPTH",
  "VIRTUAL_ENV",
  "__CF_USER_TEXT_ENCODING",
]);

it("uses one credential store and lock for concurrent CLI processes, each with only allowlisted environment names", async () => {
  const stack = await startCliStack();
  const identity = await stack.deviceIdentity("viewer");
  try {
    await installChildProbe(identity, "concurrent", stack.baseUrl);
    const runs = await Promise.all([
      stack.run(["--help", "--json"], identity),
      stack.run(["--help", "--json"], identity),
    ]);
    expect(runs.map((run) => run.exitCode)).toEqual([0, 0]);
    const reports = await childReports(identity);
    const children = reports.filter((row) => typeof row.pid === "number");
    expect(children).toHaveLength(2);
    expect(children.map((row) => row.home)).toEqual([
      identity.home,
      identity.home,
    ]);
    expect(new Set(children.map((row) => row.lock))).toEqual(
      new Set([join(identity.home, ".config/mb/.credentials.lock")]),
    );
    expect(children.map((row) => row.counter).sort()).toEqual([1, 2]);
    // Each child reports its own HOME and environment, so the same two runs
    // prove the allowlist.
    for (const child of children) {
      const names = z.array(z.string()).parse(child.names);
      expect(names.filter((name) => !ALLOWED_ENVIRONMENT.has(name))).toEqual(
        [],
      );
      expect(
        spawnSync(
          "git",
          ["-C", String(child.home), "rev-parse", "--show-toplevel"],
          {
            encoding: "utf8",
          },
        ).status,
      ).not.toBe(0);
    }
  } finally {
    await stack.close();
  }
  await expect(access(identity.home)).rejects.toThrow();
});

it("removes rate-limit rows for a created API key by its id", async () => {
  const stack = await startCliStack();
  const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
  let principalId = "";
  try {
    const identity = await stack.apiKey("viewer");
    expect(
      (
        await get(
          stack,
          `/datasets/${stack.sales}`,
          await bearer(stack, identity),
        )
      ).status,
    ).toBe(200);
    const row = (await stack.auditRows()).find(
      (entry) =>
        entry.action === "describe" &&
        entry.resource_id === `dataset:${stack.sales}`,
    );
    expect(row?.principal_id).toBe(identity.account);
    const key = await pool.query<{ id: string }>(
      "select id from service_account_api_key where account = $1",
      [identity.account],
    );
    const keyId = key.rows[0]?.id;
    expect(keyId).toBeDefined();
    if (keyId === undefined) throw new Error("fixture API key is missing");
    principalId = `api_key:${keyId}`;
    await pool.query(
      `insert into query_rate (principal_kind, principal_id, window_start, count)
       values ('service_account', $1, now(), 1)`,
      [principalId],
    );
  } finally {
    await stack.close();
  }
  try {
    const remaining = await pool.query(
      "select 1 from query_rate where principal_id = $1",
      [principalId],
    );
    expect(remaining.rowCount).toBe(0);
  } finally {
    await pool.end();
  }
});

it("removes only request address counters and preserves unrelated counters", async () => {
  const stack = await startCliStack();
  const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
  const unrelatedAddress = `198.51.100.${String(1 + Math.floor(Math.random() * 200))}`;
  const unrelatedFailure = `mb_sk_failures:${unrelatedAddress}`;
  const unrelatedRateId = randomUUID();
  const unrelatedRateKey = `unrelated-${randomUUID()}|/oauth2/token`;
  let createdFailures: string[] = [];
  let createdRateKeys: string[] = [];
  try {
    await pool.query(
      `insert into query_rate (principal_kind, principal_id, window_start, count)
       values ('service_account', $1, now(), 1)`,
      [unrelatedFailure],
    );
    await pool.query(
      `insert into rate_limit (id, key, count, last_request)
       values ($1, $2, 1, $3)`,
      [unrelatedRateId, unrelatedRateKey, Date.now()],
    );
    const identity = await stack.deviceIdentity("viewer");
    await installChildProbe(identity, "request", stack.baseUrl);
    const beforeFailures = await pool.query<{
      principal_id: string;
      count: number;
    }>(
      "select principal_id, count from query_rate where principal_id like 'mb_sk_failures:%'",
    );
    const beforeFailureCounts = new Map(
      beforeFailures.rows.map((row) => [row.principal_id, row.count]),
    );
    const beforeRateLimits = await pool.query<{ key: string; count: number }>(
      "select key, count from rate_limit",
    );
    const beforeRateCounts = new Map(
      beforeRateLimits.rows.map((row) => [row.key, row.count]),
    );
    const invalidAddress = `203.0.113.${String(1 + Math.floor(Math.random() * 200))}`;
    expect(
      (
        await fetch(`${stack.baseUrl}/api/v1/datasets/${stack.sales}`, {
          headers: {
            authorization: "Bearer mb_sk_invalid",
            "x-forwarded-for": invalidAddress,
          },
        })
      ).status,
    ).toBe(401);
    expect((await stack.run(["--help", "--json"], identity)).exitCode).toBe(0);
    const afterFailures = await pool.query<{
      principal_id: string;
      count: number;
    }>(
      "select principal_id, count from query_rate where principal_id like 'mb_sk_failures:%'",
    );
    createdFailures = afterFailures.rows
      .filter(
        (row) => row.count > (beforeFailureCounts.get(row.principal_id) ?? 0),
      )
      .map((row) => row.principal_id);
    expect(createdFailures.length).toBeGreaterThan(0);
    const afterRateLimits = await pool.query<{ key: string; count: number }>(
      "select key, count from rate_limit",
    );
    createdRateKeys = afterRateLimits.rows
      .filter(
        (row) =>
          row.key.includes("/oauth2/token") &&
          row.count > (beforeRateCounts.get(row.key) ?? 0),
      )
      .map((row) => row.key);
    expect(createdRateKeys.length).toBeGreaterThan(0);
    await stack.close();
    const failures = await pool.query(
      "select 1 from query_rate where principal_id = any($1)",
      [createdFailures],
    );
    expect(failures.rowCount).toBe(0);
    const authRows = await pool.query(
      "select 1 from rate_limit where key = any($1)",
      [createdRateKeys],
    );
    expect(authRows.rowCount).toBe(0);
    const unrelated = await pool.query(
      "select 1 from query_rate where principal_id = $1",
      [unrelatedFailure],
    );
    expect(unrelated.rowCount).toBe(1);
    const unrelatedAuth = await pool.query(
      "select 1 from rate_limit where key = $1",
      [unrelatedRateKey],
    );
    expect(unrelatedAuth.rowCount).toBe(1);
  } finally {
    try {
      await stack.close();
    } finally {
      try {
        await pool.query("delete from query_rate where principal_id = $1", [
          unrelatedFailure,
        ]);
        await pool.query("delete from rate_limit where id = $1 and key = $2", [
          unrelatedRateId,
          unrelatedRateKey,
        ]);
      } finally {
        await pool.end();
      }
    }
  }
});

it("removes an unapproved device grant and preserves grants from other fixtures", async () => {
  const stack = await startCliStack();
  const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
  const alphabet = "BCDFGHJKLMNPQRSTVWXZ";
  const unrelatedUserCode = randomUUID()
    .replaceAll("-", "")
    .slice(0, 8)
    .split("")
    .map(
      (character) => alphabet[Number.parseInt(character, 16) % alphabet.length],
    )
    .join("");
  const unrelatedId = randomUUID();
  const unrelatedDeviceCode = randomUUID();
  let issuedUserCode = "";
  try {
    await pool.query(
      `insert into device_code
         (id, device_code, user_code, expires_at, status, requested_from)
       values ($1, $2, $3, now() + interval '5 minutes', 'pending', $4)`,
      [
        unrelatedId,
        unrelatedDeviceCode,
        unrelatedUserCode,
        "fixture-unrelated",
      ],
    );
    const response = await fetch(`${stack.baseUrl}/api/auth/device/code`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: "mb-cli",
        scope: "metrics:read",
        resource: `${stack.baseUrl}/api/v1`,
      }),
    });
    expect(response.status).toBe(200);
    issuedUserCode = z
      .object({ user_code: z.string() })
      .parse(await response.json()).user_code;
    const issued = await pool.query<{ requested_from: string | null }>(
      "select requested_from from device_code where user_code = $1",
      [issuedUserCode],
    );
    expect(issued.rows[0]?.requested_from).toBeTruthy();
    await stack.close();
    const leaked = await pool.query(
      "select 1 from device_code where user_code = $1",
      [issuedUserCode],
    );
    expect(leaked.rowCount).toBe(0);
    const unrelated = await pool.query(
      "select 1 from device_code where id = $1 and user_code = $2",
      [unrelatedId, unrelatedUserCode],
    );
    expect(unrelated.rowCount).toBe(1);
  } finally {
    try {
      await stack.close();
    } finally {
      try {
        await pool.query("delete from device_code where id = $1", [
          unrelatedId,
        ]);
      } finally {
        await pool.end();
      }
    }
  }
});

it("uses real consent and fails closed while the audit table is locked", async () => {
  const stack = await startCliStack();
  try {
    const { identity, connectionId } = await oauthIdentity(stack, "viewer");
    expect(connectionId).toMatch(/^consent_/);
    expect(
      (
        await get(
          stack,
          `/datasets/${stack.sales}`,
          await bearer(stack, identity),
        )
      ).status,
    ).toBe(401);
    const admin = await accessWriteIdentity(stack);
    const token = await bearer(stack, admin);
    const grants = z
      .record(z.string(), z.object({ access_token: z.string() }))
      .parse(
        JSON.parse(
          await readFile(
            join(admin.home, ".config/mb/access-write.json"),
            "utf8",
          ),
        ),
      );
    const write = grants[stack.baseUrl];
    if (write === undefined)
      throw new Error("synthetic access write grant missing");
    const connections = await get(
      stack,
      "/admin/connections",
      write.access_token,
    );
    expect(connections.status).toBe(200);
    const listed = z
      .object({ connections: z.array(z.object({ id: z.string() })) })
      .parse(await connections.json());
    expect(listed.connections.some((each) => each.id === connectionId)).toBe(
      true,
    );
    await withAuditBlocked(stack, async () => {
      expect((await get(stack, `/datasets/${stack.sales}`, token)).status).toBe(
        503,
      );
    });
    expect((await get(stack, `/datasets/${stack.sales}`, token)).status).toBe(
      200,
    );
    const none = await stack.deviceIdentity("none");
    expect(
      (await get(stack, `/datasets/${stack.sales}`, await bearer(stack, none)))
        .status,
    ).toBe(404);
  } finally {
    await stack.close();
  }
});

it("restores shared access state exactly after overlapping CLI fixtures close", async () => {
  const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
  const snapshot = () =>
    pool.query(`select
    (select jsonb_agg(to_jsonb(a) order by id) from access_assignment a) as assignments,
    (select jsonb_agg(to_jsonb(i) order by id) from access_impersonation i) as impersonations,
    (select to_jsonb(s) from access_state s where id) as state,
    (select count(*)::int from "user" where id like 'cli-anchor-%') as anchors`);
  const before = await snapshot();
  const first = await startCliStack();
  let second: CliStack | undefined;
  try {
    second = await startCliStack();
    await first.deviceIdentity("viewer");
    await second.deviceIdentity("viewer");
    await first.close();
    expect(
      (
        await second.run(
          ["dataset", second.sales, "--json"],
          await second.apiKey("viewer"),
        )
      ).exitCode,
    ).toBe(0);
    await second.close();
    expect((await snapshot()).rows).toEqual(before.rows);
  } finally {
    await first.close();
    await second?.close();
    await pool.end();
  }
});
