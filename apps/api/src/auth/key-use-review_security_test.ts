import { Hono } from "hono";
import { createAuthenticate, resourcesFor } from "./authenticate.js";
import { apiKeyRuntime } from "./api-keys.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { roleUrl } from "../../test/database.js";
import { createLogger } from "../log.js";
import { randomUUID } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  enrolled,
  from,
  migrator,
  withApiKeys,
  BASE,
} from "../../test/service-account.js";
import { forge } from "../../test/mcp-harness.js";

it("stamps key-pair use only after scope and role checks", async () => {
  const account = await enrolled();
  const tokens = z
    .object({ access_token: z.string() })
    .parse(await (await account.token()).json());
  const source = {
    header: decodeProtectedHeader(tokens.access_token),
    claims: decodeJwt(tokens.access_token),
  };
  const malformed = [
    await forge(source, { scope: "" }),
    await forge(source, { sa_role: `missing_${randomUUID()}` }),
  ];
  for (const [index, token] of malformed.entries())
    expect((await account.whoami(token)).status).toBe(index === 0 ? 403 : 401);
  const read = async () =>
    (
      await migrator.query<{ last_used_at: Date | null }>(
        "select last_used_at from service_account_key where client_id=$1 and kid=$2",
        [`sa:${account.name}`, account.pair.kid],
      )
    ).rows[0]?.last_used_at;
  expect(await read()).toBeNull();
  expect((await account.whoami(tokens.access_token)).status).toBe(200);
  expect(await read()).toBeInstanceOf(Date);
});

it("does not queue twelve valid requests behind a recently used key's locked row", async () => {
  const account = await enrolled();
  const tokens = z
    .object({ access_token: z.string() })
    .parse(await (await account.token()).json());
  expect((await account.whoami(tokens.access_token)).status).toBe(200);
  const before = (
    await migrator.query<{ last_used_at: Date }>(
      "select last_used_at from service_account_key where client_id=$1 and kid=$2",
      [`sa:${account.name}`, account.pair.kid],
    )
  ).rows[0]?.last_used_at;
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query(
    "select id from service_account_key where client_id=$1 and kid=$2 for update",
    [`sa:${account.name}`, account.pair.kid],
  );
  const requests = Promise.all(
    Array.from({ length: 12 }, () =>
      from(account.built.rest, "/api/v1/whoami", {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      }),
    ),
  );
  let outcome: string;
  try {
    outcome = await Promise.race([
      requests.then(() => "completed"),
      new Promise<string>((resolve) =>
        setTimeout(() => {
          resolve("blocked");
        }, 1000),
      ),
    ]);
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  const responses = await requests;
  expect(outcome).toBe("completed");
  expect(responses.map((response) => response.status)).toEqual(
    Array(12).fill(200),
  );
  expect(
    (
      await migrator.query<{ last_used_at: Date }>(
        "select last_used_at from service_account_key where client_id=$1 and kid=$2",
        [`sa:${account.name}`, account.pair.kid],
      )
    ).rows[0]?.last_used_at,
  ).toEqual(before);
});

it.each(["key_pair", "api_key"] as const)(
  "does not queue twelve valid requests behind an old locked %s stamp",
  async (kind) => {
    const deadline = deadlinedPool(roleUrl("api_rw"));
    const account =
      kind === "key_pair" ? await enrolled() : await withApiKeys();
    const credential =
      "token" in account
        ? z
            .object({ access_token: z.string() })
            .parse(await (await account.token()).json()).access_token
        : (await account.make()).key;
    const sql =
      kind === "key_pair"
        ? "update service_account_key set last_used_at=now()-interval '2 minutes' where client_id=$1"
        : "update service_account_api_key set last_used_at=now()-interval '2 minutes' where account=$1";
    await migrator.query(sql, [
      kind === "key_pair" ? `sa:${account.name}` : account.name,
    ]);
    const authenticate = createAuthenticate(
      { ...account.built.auth, deadlinePool: deadline },
      apiKeyRuntime(deadline),
    );
    const rest = new Hono();
    rest.get("/api/v1/whoami", async (c) =>
      c.json(await authenticate(c, resourcesFor(new URL(BASE)).api)),
    );
    const lock = await migrator.connect();
    await lock.query("begin");
    await lock.query(
      kind === "key_pair"
        ? "select id from service_account_key where client_id=$1 for update"
        : "select id from service_account_api_key where account=$1 for update",
      [kind === "key_pair" ? `sa:${account.name}` : account.name],
    );
    const requests = Promise.all(
      Array.from({ length: 12 }, () =>
        from(rest, "/api/v1/whoami", {
          headers: { authorization: `Bearer ${credential}` },
        }),
      ),
    );
    let outcome: string;
    try {
      outcome = await Promise.race([
        requests.then(() => "completed"),
        new Promise<string>((resolve) => {
          setTimeout(() => {
            resolve("blocked");
          }, 2000);
        }),
      ]);
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    const responses = await requests;
    await deadline.end();
    expect(outcome).toBe("completed");
    expect(responses.map((response) => response.status)).toEqual(
      Array(12).fill(200),
    );
  },
);

it.each(["key_pair", "api_key"] as const)(
  "logs a failed %s stamp and still authenticates",
  async (kind) => {
    const account =
      kind === "key_pair" ? await enrolled() : await withApiKeys();
    const credential =
      "token" in account
        ? z
            .object({ access_token: z.string() })
            .parse(await (await account.token()).json()).access_token
        : (await account.make()).key;
    const lines: string[] = [];
    Object.assign(account.built.auth, {
      logger: createLogger("warn", (line) => lines.push(line)),
    });
    await migrator.query(`create function stamp_failure() returns trigger language plpgsql as $$ begin raise exception 'synthetic stamp failure' using errcode='57014'; end $$;
 create trigger stamp_failure before update of last_used_at on service_account_key for each row execute function stamp_failure();
 create trigger stamp_failure before update of last_used_at on service_account_api_key for each row execute function stamp_failure()`);
    try {
      const response = await from(account.built.rest, "/api/v1/whoami", {
        headers: { authorization: `Bearer ${credential}` },
      });
      expect(response.status).toBe(200);
      expect(lines.map((line): unknown => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          msg: "Credential last-use stamp failed",
          sqlstate: "57014",
        }),
      );
      expect(lines.join("")).not.toContain(credential);
    } finally {
      await migrator.query(
        "drop trigger stamp_failure on service_account_key; drop trigger stamp_failure on service_account_api_key; drop function stamp_failure()",
      );
    }
  },
);
