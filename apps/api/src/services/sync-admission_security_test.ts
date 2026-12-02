import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createAuthorizer } from "../access/authorize.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { syncServiceFixture } from "../../test/sync-service.js";
import { pollSync, SyncOperationError } from "../db/sync-grants.js";

// These service-level probes use real Postgres and Cerbos. They do not replace
// the production API image check under container limits.
const fixture = syncServiceFixture();
const { database } = fixture;
beforeAll(() => fixture.start());
afterAll(() => fixture.stop());
beforeEach(() => fixture.reset());

/** Milliseconds from admission until a grant is visible to the worker, or null by the deadline. */
async function admitAndWait(operation: "read" | "preview" = "read") {
  await database.admin.query(
    "update sync_authorization_request set completed_at=clock_timestamp() where completed_at is null",
  );
  const started = performance.now();
  const { request_id } = await database.request(operation);
  while (performance.now() - started < 2000) {
    const grant = await pollSync(database.consumer, request_id);
    if (grant) return { request_id, ms: performance.now() - started };
    await sleep(10);
  }
  return { request_id, ms: null };
}

/** A Cerbos relay that answers after a fixed delay. */
async function slowCerbos(delayMs: number) {
  const server = createServer((incoming, outgoing) => {
    const relay = httpRequest(
      new URL(incoming.url ?? "/", cerbosUrl()),
      { method: incoming.method, headers: incoming.headers },
      (response) => {
        setTimeout(() => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        }, delayMs);
      },
    );
    relay.on("error", (error) => outgoing.destroy(error));
    incoming.pipe(relay);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  return {
    url: new URL(`http://127.0.0.1:${String(address.port)}`),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

it("starts nothing on import or construction and stops every task", async () => {
  const service = fixture.service();
  const quiet = await admitAndWait();
  expect(quiet.ms).toBeNull();
  await service.start();
  const granted = await admitAndWait();
  expect(granted.ms).toBeLessThan(2000);
  await service.stop();
  const stopped = await admitAndWait();
  expect(stopped.ms).toBeNull();
  expect(service.counts()).toEqual({
    granted: 1,
    refused: 0,
    late: 0,
    failed: 0,
  });
});

it("grants by NOTIFY, recovers a lost NOTIFY by scan and survives a dead listener", async () => {
  const listeners: pg.Client[] = [];
  const service = fixture.service(undefined, {
    listener: () => {
      const client = new pg.Client({ connectionString: roleUrl("api_rw") });
      listeners.push(client);
      return client;
    },
  });
  await service.start();
  const notified = await admitAndWait();
  expect(notified.ms).toBeLessThan(2000);
  // A lost NOTIFY costs at most one 250 ms scan.
  listeners[0]?.removeAllListeners("notification");
  const scanned = await admitAndWait();
  expect(scanned.ms).toBeLessThan(2000);
  await database.admin.query(
    "select pg_terminate_backend(pid) from pg_stat_activity where query ilike 'listen sync_authorization%'",
  );
  const during = await admitAndWait();
  expect(during.ms).toBeLessThan(2000);
  await sleep(1500);
  expect(listeners).toHaveLength(2);
  const after = await admitAndWait();
  expect(after.ms).toBeLessThan(2000);
  process.stderr.write(
    `sync grant ms ${JSON.stringify({
      notified: notified.ms,
      scanned: scanned.ms,
      during: during.ms,
      after: after.ms,
    })}\n`,
  );
});

it("refuses instead of granting late when Cerbos or the decision lock is slow", async () => {
  const slow = await slowCerbos(1500);
  try {
    const service = fixture.service(undefined, {
      authorizer: createAuthorizer(slow.url),
    });
    await service.start();
    const started = performance.now();
    const late = await admitAndWait();
    expect(late.ms).toBeNull();
    expect(service.counts()).toMatchObject({ granted: 0, refused: 1 });
    // No grant appears after the deadline either.
    await sleep(600);
    expect(await pollSync(database.consumer, late.request_id)).toBeNull();
    process.stderr.write(
      `sync slow Cerbos refusal ${JSON.stringify({
        request_wait_ms: Math.round(performance.now() - started),
        decision_delay_ms: 1500,
        grant_after_delay: false,
      })}\n`,
    );
    await service.stop();
  } finally {
    slow.close();
  }
  const service = fixture.service();
  const holder = new pg.Client({ connectionString: roleUrl("migrator") });
  await holder.connect();
  try {
    await holder.query("begin");
    await holder.query(
      "select pg_advisory_xact_lock(hashtextextended('metrics_book.sync',0))",
    );
    await service.start();
    const blocked = await admitAndWait().catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(SyncOperationError);
    expect(blocked).toMatchObject({ code: "sync.busy" });
  } finally {
    await holder.query("rollback");
    await holder.end();
  }
  const freed = await admitAndWait();
  expect(freed.ms).toBeLessThan(2000);
});

it("keeps one request with no backlog and meets the deadline under CPU pressure", async () => {
  const service = fixture.service();
  await service.start();
  // A busy event-loop peer: the dispatcher shares its process with the API's work.
  const burners = [0, 1].map(
    () =>
      new Worker("const end = Date.now() + 4000; while (Date.now() < end) {}", {
        eval: true,
      }),
  );
  try {
    const pressured = await admitAndWait();
    expect(pressured.ms).toBeLessThan(2000);
    await database.admin.query(
      "update sync_admission set last_admitted_at=clock_timestamp()-interval '1 second'",
    );
    const { request_id } = await database.request("read");
    await expect(database.request("read")).rejects.toMatchObject({
      code: "sync.busy",
    });
    expect(
      (
        await database.api.query(
          "select count(*)::int as n from sync_authorization_request where completed_at is null and id<>$1",
          [request_id],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    process.stderr.write(
      `sync grant ms under pressure ${String(pressured.ms)}\n`,
    );
  } finally {
    await Promise.all(burners.map((burner) => burner.terminate()));
  }
});
