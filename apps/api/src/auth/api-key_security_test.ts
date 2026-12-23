import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  apiKeys,
  BASE,
  body,
  build,
  freshAddress,
  from,
  migrator,
  pool,
  withApiKeys,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { createLogger } from "../log.js";
import {
  API_KEY_FAILURE_LIMIT,
  API_KEY_RATE_LIMIT,
  type ApiKeyRuntime,
  apiKeyRuntime,
} from "./api-keys.js";
import { createAuthenticate, resourcesFor } from "./authenticate.js";

/**
 * Waits for the next rate-limit window when fewer than `seconds` are left in
 * this one, by the database's clock, which the limiter counts by. A test that
 * counts requests against a limit would otherwise split them across two
 * windows when the minute turns under it.
 */
async function roomInWindow(windowSeconds: number, seconds = 3) {
  const { rows } = await migrator.query<{ left: number }>(
    `select (floor(extract(epoch from now()) / $1::int) * $1::int + $1::int
       - extract(epoch from now()))::float8 as left`,
    [windowSeconds],
  );
  const left = rows[0]?.left ?? 0;
  if (left < seconds)
    await new Promise((done) => setTimeout(done, (left + 0.2) * 1000));
}

/** What a refused caller sees, whole: status, challenge and body. */
async function seen(response: Response) {
  return {
    status: response.status,
    challenge: response.headers.get("www-authenticate"),
    cache: response.headers.get("cache-control"),
    body: await response.text(),
  };
}

/** Moves a key back in time, and its account's enabling with it, so only the age and expiry under test decide. */
const age = async (
  id: string,
  createdDaysAgo: number,
  expiresInDays: number,
) => {
  await migrator.query(
    `update service_account set enabled_at = now() - interval '400 days'
     where name = (select account from service_account_api_key where id = $1)`,
    [id],
  );
  await migrator.query(
    `update service_account_api_key
     set created_at = now() - make_interval(days => $2::int),
         expires_at = now() + make_interval(days => $3::int)
     where id = $1`,
    [id, createdDaysAgo, expiresInDays],
  );
};

describe("a request with an API key", () => {
  it("acts as the account with the roles and attributes its declaration gives now, and stamps last_used_at", async () => {
    const w = await withApiKeys({ roles: ["viewer", "analyst"] });
    const { id, key } = await w.make();
    const response = await w.whoami(key);
    expect(response.status).toBe(200);
    expect(await body(response)).toMatchObject({
      kind: "service_account",
      id: w.name,
      roles: ["viewer", "analyst"],
      attributes: { markets: ["DK"] },
      via: "api",
      client_id: `api_key:${id}`,
    });
    const { rows } = await migrator.query<{ last_used_at: Date | null }>(
      "select last_used_at from service_account_api_key where id = $1",
      [id],
    );
    expect(rows[0]?.last_used_at).toBeInstanceOf(Date);

    // The roles are the declaration's at each request, not those at the key's making.
    const changed = build([{ ...w.declared, roles: ["finance_viewer"] }]);
    const later = await w.whoami(key, undefined, changed.rest);
    expect((await body(later)).roles).toEqual(["finance_viewer"]);
  });

  it("answers every failing key with one 401 and one body: unknown, malformed, expired, revoked, undeclared, disabled", async () => {
    const w = await withApiKeys();
    const expired = await w.make();
    await age(expired.id, 2, -1);
    const revoked = await w.make();
    await apiKeys(w.built, w.cookie, w.name, "DELETE", undefined, revoked.id);
    const other = await withApiKeys();
    const undeclared = await other.make();
    const gone = build([]);
    const notApi = build([
      { ...other.declared, credential_kinds: ["key_pair"] },
    ]);
    const stale = await w.make();
    // Each key is refused for its own reason while the account is still allowed.
    expect((await w.whoami(stale.key)).status).toBe(200);

    const bad = [
      `mb_sk_${randomBytes(32).toString("base64url")}`,
      "mb_sk_",
      "mb_sk_short",
      `mb_sk_${"A".repeat(200)}`,
      expired.key,
      revoked.key,
    ];
    const answers = [
      ...(await Promise.all(bad.map((key) => w.whoami(key)))),
      await w.whoami(undeclared.key, undefined, gone.rest),
      await w.whoami(undeclared.key, undefined, notApi.rest),
    ];
    // And the sync of a deploy that removed the account refuses the rest.
    await migrator.query(
      "update service_account set api_keys_allowed = false where name = $1",
      [w.name],
    );
    answers.push(await w.whoami(stale.key));
    const [first, ...rest] = await Promise.all(answers.map(seen));
    expect(first?.status).toBe(401);
    expect(first?.body).toBe('{"error":"unauthorized"}');
    for (const each of rest) expect(each).toEqual(first);
    // The same words a bad JWT gets, so nothing says an API key was tried.
    const jwt = await seen(await w.whoami("not.a.jwt"));
    expect(jwt).toEqual(first);
  });

  it("refuses a key older than the declaration's max_key_age_days, even if its own expiry is later", async () => {
    const w = await withApiKeys({ max_key_age_days: 30 });
    const { id, key } = await w.make({ expires_in_days: 30 });
    expect((await w.whoami(key)).status).toBe(200);
    await age(id, 31, 29);
    expect((await w.whoami(key)).status).toBe(401);
  });

  it("holds the key to source_cidrs as a key pair's token is, and counts no request from outside them", async () => {
    const w = await withApiKeys({ source_cidrs: ["10.1.0.0/16"] });
    const { id, key } = await w.make();
    const inside = await w.whoami(key, "10.1.2.3");
    expect(inside.status).toBe(200);
    const unknown = await seen(await w.whoami(`mb_sk_${"A".repeat(43)}`));
    for (const address of ["10.2.0.1", "192.0.2.1", "2001:db8::1"])
      expect(await seen(await w.whoami(key, address)), address).toEqual(
        unknown,
      );
    // No address the proxy could resolve: refused, never a stand-in.
    const none = await w.built.rest.request("/api/v1/whoami", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(await seen(none)).toEqual(unknown);
    const counted = await migrator.query<{ count: number }>(
      "select count from query_rate where principal_id = $1",
      [`api_key:${id}`],
    );
    expect(counted.rows[0]?.count).toBe(1);
  });

  it("is rate limited per key, counted in Postgres across two instances", async () => {
    const w = await withApiKeys();
    const mine = await w.make();
    const other = await w.make();
    const second = build([w.declared]);
    await roomInWindow(API_KEY_RATE_LIMIT.windowSeconds, 5);
    const instances = [w.built.rest, second.rest];
    const { limit } = API_KEY_RATE_LIMIT;
    const statuses: number[] = [];
    for (let each = 0; each < limit + 1; each += 1)
      statuses.push(
        (await w.whoami(mine.key, freshAddress(), instances[each % 2])).status,
      );
    expect(statuses.slice(0, limit).every((status) => status === 200)).toBe(
      true,
    );
    expect(statuses[limit]).toBe(429);
    const limited = await w.whoami(mine.key, freshAddress(), second.rest);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await body(limited)).toMatchObject({ error: "rate_limited" });
    // Another key of the same account has its own count.
    expect((await w.whoami(other.key)).status).toBe(200);
  });
});

describe("where an API key is taken", () => {
  it("is /api/v1 only: at the connector it is refused like any bad token, a valid key included", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    expect((await w.whoami(key)).status).toBe(200);
    const at = (token: string) =>
      from(
        w.built.rest,
        "/api/mcp/whoami",
        { headers: { authorization: `Bearer ${token}` } },
        freshAddress(),
      );
    const junk = await seen(await at("not.a.jwt"));
    expect(junk.status).toBe(401);
    expect(junk.challenge).toContain("resource_metadata");
    expect(await seen(await at(key))).toEqual(junk);
    expect(await seen(await at(`mb_sk_${"A".repeat(43)}`))).toEqual(junk);
  });
});

describe("the pool and the counters of API key lookups", () => {
  it("never touch the pool given to createAuth: a lookup, a stamp and both counts use the runtime's own", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const elsewhere = new pg.Pool({ connectionString: roleUrl("api_rw") });
    await elsewhere.end();
    const { api } = resourcesFor(new URL(BASE));
    const asked = (runtime: ApiKeyRuntime) => {
      const authenticate = createAuthenticate(w.built.auth, runtime);
      const rest = new Hono();
      rest.get("/x", async (c) => c.json(await authenticate(c, api)));
      return (token: string) =>
        from(rest, "/x", { headers: { authorization: `Bearer ${token}` } });
    };
    // Counters on the working pool, the lookup pool closed: only the lookup fails.
    const lookupOnly = asked({ ...apiKeyRuntime(pool), pool: elsewhere });
    expect((await lookupOnly(key)).status).toBe(503);
    expect((await lookupOnly(`mb_sk_${"A".repeat(43)}`)).status).toBe(503);
    // The other way round: the counters fail, the lookup would not.
    const countersOnly = asked({
      ...apiKeyRuntime(elsewhere),
      pool,
    });
    expect((await countersOnly(key)).status).toBe(503);
    // The runtime's pool is the one the keys are read on when all is well.
    expect((await asked(apiKeyRuntime(pool))(key)).status).toBe(200);
  });
});

describe("failed API key attempts from one address", () => {
  const bucketOf = (address: string) => `mb_sk_failures:${address}`;
  const countOf = async (address: string) =>
    (
      await migrator.query<{ count: number }>(
        "select coalesce(sum(count), 0)::int as count from query_rate where principal_id = $1",
        [bucketOf(address)],
      )
    ).rows[0]?.count;
  /** The address has already failed this many times in the current minute. */
  const seed = async (address: string, failures: number) => {
    await roomInWindow(API_KEY_FAILURE_LIMIT.windowSeconds);
    return migrator.query(
      `insert into query_rate (principal_kind, principal_id, window_start, count)
       values ('service_account', $1,
         to_timestamp(floor(extract(epoch from now()) / $3::int) * $3::int), $2)`,
      [bucketOf(address), failures, API_KEY_FAILURE_LIMIT.windowSeconds],
    );
  };
  const junk = () => `mb_sk_${randomBytes(32).toString("base64url")}`;
  const { limit } = API_KEY_FAILURE_LIMIT;

  it("are counted, and reach 429 with Retry-After at the limit", async () => {
    const w = await withApiKeys();
    const address = freshAddress();
    await seed(address, limit - 1);
    // The last failure the minute allows is an ordinary 401, and is counted.
    expect((await w.whoami(junk(), address)).status).toBe(401);
    expect(await countOf(address)).toBe(limit);
    // The next is stopped before any lookup, and counts nothing more.
    const limited = await w.whoami(junk(), address);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect(await body(limited)).toMatchObject({ error: "rate_limited" });
    expect(await countOf(address)).toBe(limit);
    await migrator.query("delete from query_rate where principal_id = $1", [
      bucketOf(address),
    ]);
  });

  it("are the only thing counted: a valid key never counts against the address", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const address = freshAddress();
    for (let each = 0; each < 5; each += 1)
      expect((await w.whoami(key, address)).status).toBe(200);
    expect(await countOf(address)).toBe(0);
    // Every way a key can fail after the lookup counts, not only an unknown one.
    const expired = await w.make();
    await migrator.query(
      "update service_account_api_key set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where id = $1",
      [expired.id],
    );
    expect((await w.whoami(expired.key, address)).status).toBe(401);
    expect((await w.whoami(key, address)).status).toBe(200);
    expect(await countOf(address)).toBe(1);
    await migrator.query("delete from query_rate where principal_id = $1", [
      bucketOf(address),
    ]);
  });

  it("stop a valid key too, with 429 and never a 401, from that address alone", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const busy = freshAddress();
    await seed(busy, limit);
    // The message names the seconds left, which may change between two requests.
    // Each answer has to name its own wait; the rest is compared whole.
    const refusal = async (response: Response) => {
      expect(response.status).toBe(429);
      const wait = response.headers.get("retry-after") ?? "";
      expect(wait).toMatch(/^\d+$/);
      expect(Number(wait)).toBeGreaterThanOrEqual(1);
      expect(Number(wait)).toBeLessThanOrEqual(
        API_KEY_FAILURE_LIMIT.windowSeconds,
      );
      const text = await response.text();
      const named = `Retry in ${wait} seconds`;
      expect(text).toContain(named);
      return text.replace(named, "Retry in N seconds");
    };
    const refusedBody = await refusal(await w.whoami(key, busy));
    expect(JSON.parse(refusedBody)).toMatchObject({ error: "rate_limited" });
    // It names the address, not the key: the same answer for a key that never existed.
    expect(await refusal(await w.whoami(junk(), busy))).toBe(refusedBody);
    expect((await w.whoami(key, freshAddress())).status).toBe(200);
    await migrator.query("delete from query_rate where principal_id = $1", [
      bucketOf(busy),
    ]);
  });

  it("are counted across two instances", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const second = build([w.declared]);
    const address = freshAddress();
    await seed(address, limit - 2);
    // One failure on each instance reaches the limit between them.
    expect((await w.whoami(junk(), address)).status).toBe(401);
    expect((await w.whoami(junk(), address, second.rest)).status).toBe(401);
    expect(await countOf(address)).toBe(limit);
    for (const instance of [w.built.rest, second.rest])
      expect((await w.whoami(key, address, instance)).status).toBe(429);
    await migrator.query("delete from query_rate where principal_id = $1", [
      bucketOf(address),
    ]);
  });
});

describe("failed API key attempts, bucketed by network", () => {
  const { limit } = API_KEY_FAILURE_LIMIT;
  const junk = () => `mb_sk_${randomBytes(32).toString("base64url")}`;
  const seed = async (bucket: string, failures: number) => {
    await roomInWindow(API_KEY_FAILURE_LIMIT.windowSeconds);
    return migrator.query(
      `insert into query_rate (principal_kind, principal_id, window_start, count)
       values ('service_account', $1,
         to_timestamp(floor(extract(epoch from now()) / $3::int) * $3::int), $2)`,
      [
        `mb_sk_failures:${bucket}`,
        failures,
        API_KEY_FAILURE_LIMIT.windowSeconds,
      ],
    );
  };
  const clear = (bucket: string) =>
    migrator.query("delete from query_rate where principal_id = $1", [
      `mb_sk_failures:${bucket}`,
    ]);
  /** A /64 no other test uses: 2001:db8:<a>:<b>::/64 */
  const network = () => {
    const a = randomBytes(2).toString("hex");
    const b = randomBytes(2).toString("hex");
    return {
      host: (rest: string) => `2001:db8:${a}:${b}:${rest}`,
      bucket: `2001:0db8:${a}:${b}::/64`,
    };
  };

  it("share one count across a whole IPv6 /64, so a host cannot spread failures over 2^64 addresses", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const home = network();
    await seed(home.bucket, limit - 1);
    // One failure from one host of the /64 uses the last the minute allows...
    expect((await w.whoami(junk(), home.host("0:0:0:1"))).status).toBe(401);
    // ...and another host of the same /64 is stopped, valid key or not.
    expect(
      (await w.whoami(junk(), home.host("abcd:1234:5678:9abc"))).status,
    ).toBe(429);
    expect((await w.whoami(key, home.host("ffff:ffff:ffff:ffff"))).status).toBe(
      429,
    );
    // A neighbouring /64 is a bucket of its own.
    const next = network();
    expect((await w.whoami(key, next.host("0:0:0:1"))).status).toBe(200);
    await clear(home.bucket);
  });

  it("stay per address for IPv4", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const busy = freshAddress();
    const beside = freshAddress();
    await seed(busy, limit);
    expect((await w.whoami(key, busy)).status).toBe(429);
    expect((await w.whoami(key, beside)).status).toBe(200);
    await clear(busy);
  });
});

describe("the key limiter", () => {
  it("is the one the runtime holds, so main.ts can give it the pool with a deadline", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const calls: string[] = [];
    const authenticate = createAuthenticate(w.built.auth, {
      ...apiKeyRuntime(pool),
      keyLimiter: {
        take: (principal) => {
          calls.push(principal.id);
          return Promise.resolve({ allowed: false, retryAfter: 7 });
        },
        peek: () => Promise.resolve({ allowed: true }),
      },
    });
    const { api } = resourcesFor(new URL(BASE));
    const rest = new Hono();
    rest.get("/x", async (c) => c.json(await authenticate(c, api)));
    const limited = await from(rest, "/x", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    expect(calls).toEqual([expect.stringMatching(/^api_key:/)]);
  });
});

describe("the key in logs and answers", () => {
  it("appears in no log line, whether it works, is refused or is revoked", async () => {
    const lines: string[] = [];
    const logged = createLogger("debug", (line) => lines.push(line));
    const w = await withApiKeys();
    const watched = build([w.declared], {}, logged);
    const key = (await w.make()).key;
    await w.whoami(key, undefined, watched.rest);
    await from(
      watched.app,
      `/api/v1/admin/service-accounts/${w.name}/api-keys/${key}`,
      { method: "DELETE", headers: { authorization: `Bearer ${key}` } },
    );
    await from(
      watched.app,
      `/api/v1/admin/service-accounts/${w.name}/api-keys`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
      },
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(key.slice("mb_sk_".length));
  });
});
