import { EventEmitter } from "node:events";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { forgetPlanSyntax, planSyntaxKept } from "../semantic/plan-syntax.js";
import {
  CATALOG_CHANGE_CHANNEL,
  keepTagCatalogsWarm,
  type TagKeeperListener,
  aheadOfListening,
  warmPlanProofs,
} from "./masking-warm.js";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A listener connection that records what the keeper sends it. Like
 * pg-pool's, a second release throws. `lose` fails the LISTEN as pg does on a
 * dropped socket: the error event first, then the query's rejection.
 */
function fakeListener(lose = false) {
  const emitter = new EventEmitter();
  const sent: string[] = [];
  const released: (boolean | undefined)[] = [];
  const client: TagKeeperListener = Object.assign(emitter, {
    query: (sql: string) => {
      sent.push(sql);
      if (!lose) return Promise.resolve();
      emitter.emit("error", new Error("connection lost"));
      return Promise.reject(new Error("Connection terminated unexpectedly"));
    },
    release: (broken?: boolean) => {
      if (released.length > 0)
        throw new Error(
          "Release called on client which has already been released",
        );
      released.push(broken);
    },
  });
  return { emitter, client, sent, released };
}

/** A query service whose reads take `ms` and are recorded. */
function recordingService(ms = 0) {
  const calls: (readonly string[] | undefined)[] = [];
  let fail = false;
  return {
    calls,
    failNext: () => {
      fail = true;
    },
    service: {
      warmTagCatalogs: async (datasets?: readonly string[]) => {
        calls.push(datasets);
        await tick(ms);
        if (fail) {
          fail = false;
          throw new Error("database down");
        }
        return datasets?.length ?? 0;
      },
    },
  };
}

describe("the tag catalog keeper", () => {
  it("listens before its first read, reads on each notice, and coalesces notices during a read", async () => {
    const listener = fakeListener();
    const { service, calls } = recordingService(20);
    const keeper = keepTagCatalogsWarm(service, ["orders", "customers"], {
      listener: () => Promise.resolve(listener.client),
      failed: () => undefined,
      safetyMs: 60_000,
    });
    await keeper.ready;
    // Listening first: a change that commits during the first read is noticed.
    expect(listener.sent).toEqual([`listen ${CATALOG_CHANGE_CHANNEL}`]);
    expect(calls).toEqual([["orders", "customers"]]);

    // No clock between notices: nothing more is read until one arrives.
    await tick(50);
    expect(calls).toHaveLength(1);

    // Three notices during one read make one read after it, of the kept datasets.
    listener.emitter.emit("notification");
    await tick(5);
    listener.emitter.emit("notification");
    listener.emitter.emit("notification");
    await tick(80);
    expect(calls).toEqual([["orders", "customers"], undefined, undefined]);

    await keeper.stop();
    expect(listener.sent.at(-1)).toBe(`unlisten ${CATALOG_CHANGE_CHANNEL}`);
    expect(listener.released).toEqual([false]);
    listener.emitter.emit("notification");
    await tick(30);
    expect(calls).toHaveLength(3);
  });

  it("reads the definitions again after each change, and waits for none of them", async () => {
    const listener = fakeListener();
    const { service, calls } = recordingService();
    const reports: unknown[] = [];
    let defined = 0;
    let finish = (): void => undefined;
    const keeper = keepTagCatalogsWarm(
      {
        ...service,
        warmDefinitions: () => {
          defined += 1;
          return new Promise((resolve) => {
            finish = () => {
              resolve(1);
            };
          });
        },
      },
      ["orders"],
      {
        listener: () => Promise.resolve(listener.client),
        failed: (error) => reports.push(error),
      },
    );
    await keeper.ready;
    // The start reads them itself, before the api listens.
    expect(defined).toBe(0);
    // anfra hangs on the first read: the tag catalogs are still read.
    for (const times of [2, 3, 4]) {
      listener.emitter.emit("notification");
      await tick(10);
      expect(calls).toHaveLength(times);
    }
    expect(defined).toBe(1);
    // The changes that came meanwhile make one more read.
    finish();
    await tick(10);
    expect(defined).toBe(2);
    await keeper.stop();
    finish();
    await tick(10);
    expect(defined).toBe(2);
    expect(reports).toEqual([]);
  });

  it("reports a failed read and keeps reading on the next notice", async () => {
    const listener = fakeListener();
    const { service, calls, failNext } = recordingService();
    const reports: unknown[] = [];
    failNext();
    const keeper = keepTagCatalogsWarm(service, ["orders"], {
      listener: () => Promise.resolve(listener.client),
      failed: (error) => reports.push(error),
    });
    await keeper.ready;
    expect(reports).toHaveLength(1);
    listener.emitter.emit("notification");
    await tick(10);
    expect(calls).toHaveLength(2);
    await keeper.stop();
  });

  it("reads on its safety tick, and listens again once its connection is lost", async () => {
    const first = fakeListener();
    const second = fakeListener();
    const connections = [first.client, second.client];
    const { service, calls } = recordingService();
    const reports: unknown[] = [];
    const keeper = keepTagCatalogsWarm(service, [], {
      listener: () => {
        const next = connections.shift();
        return next
          ? Promise.resolve(next)
          : Promise.reject(new Error("no connection"));
      },
      failed: (error) => {
        reports.push(error);
        throw new Error("logger down");
      },
      safetyMs: 15,
    });
    await keeper.ready;
    first.emitter.emit("error", new Error("connection lost"));
    expect(first.released).toEqual([true]);
    await tick(60);
    // The tick listened again on a new connection and read without a notice.
    expect(second.sent).toEqual([`listen ${CATALOG_CHANGE_CHANNEL}`]);
    expect(calls.length).toBeGreaterThan(1);
    expect(reports).toHaveLength(1);
    second.emitter.emit("notification");
    await keeper.stop();
    expect(second.released).toEqual([false]);
  });

  it("releases a connection lost during LISTEN once, and reports it once", async () => {
    const listener = fakeListener(true);
    const { service, calls } = recordingService();
    const reports: unknown[] = [];
    const keeper = keepTagCatalogsWarm(service, ["orders"], {
      listener: () => Promise.resolve(listener.client),
      failed: (error) => reports.push(error),
    });
    await keeper.ready;
    expect(listener.released).toEqual([true]);
    expect(reports).toHaveLength(1);
    expect(calls).toEqual([["orders"]]);
    await keeper.stop();
  });

  it("releases a connection that opens after it stopped, and waits for it", async () => {
    const late = fakeListener();
    let connects = 0;
    const keeper = keepTagCatalogsWarm(recordingService().service, [], {
      listener: async () => {
        connects += 1;
        if (connects === 1) throw new Error("no connection");
        await tick(40);
        return late.client;
      },
      failed: () => undefined,
      safetyMs: 10,
    });
    await keeper.ready;
    // The tick is opening a connection when the keeper stops.
    await tick(20);
    expect(connects).toBe(2);
    await keeper.stop();
    expect(late.released).toEqual([undefined]);
    expect(late.sent).toEqual([]);
  });

  it("serves without a listener when listening fails, reading on its tick", async () => {
    const { service, calls } = recordingService();
    const reports: unknown[] = [];
    const keeper = keepTagCatalogsWarm(service, ["orders"], {
      listener: () => Promise.reject(new Error("no connection")),
      failed: (error) => reports.push(error),
      safetyMs: 10,
    });
    await keeper.ready;
    expect(calls).toEqual([["orders"]]);
    await tick(45);
    expect(calls.length).toBeGreaterThan(1);
    expect(reports.length).toBeGreaterThan(1);
    await keeper.stop();
  });
});

describe("the plan proof warm-up", () => {
  const plan = (n: number) =>
    `select o.order_id, sum(o.amount) as amount_${String(n)} from marts.orders o group by 1`;

  it("parses each kept plan once, up to its limit, and stops when asked", async () => {
    forgetPlanSyntax();
    const warm = warmPlanProofs([plan(1), plan(1), plan(2), plan(3)], 2);
    expect(await warm.done).toBe(2);
    expect(planSyntaxKept().plans).toBe(2);

    forgetPlanSyntax();
    const stopped = warmPlanProofs([plan(4), plan(5), plan(6)]);
    await stopped.stop();
    expect(await stopped.done).toBe(0);
    // A plan a proof refuses is left to its reader's query.
    expect(await warmPlanProofs(["select 1; select 2", "not sql"]).done).toBe(
      2,
    );
  });
});

describe("what the api reads before it listens", () => {
  it("waits for all of it, a failure too, and never longer than its limit", async () => {
    const failed = Promise.reject(new Error("anfra did not answer"));
    expect(await aheadOfListening([tick(5), failed], 1_000)).toBe(true);
    const never = new Promise(() => undefined);
    const started = performance.now();
    expect(await aheadOfListening([never, tick(1)], 30)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe(`channel ${CATALOG_CHANGE_CHANNEL}`, () => {
  const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
  const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
  afterAll(() => Promise.all([migrator.end(), api.end()]));

  /** Resolves on the next notice on the channel, or false after two seconds. */
  async function listening() {
    const client = await api.connect();
    await client.query("listen catalog_change");
    const next = () =>
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          client.removeListener("notification", heard);
          resolve(false);
        }, 2_000);
        function heard() {
          clearTimeout(timer);
          client.removeListener("notification", heard);
          resolve(true);
        }
        client.on("notification", heard);
      });
    return {
      next,
      close: async () => {
        await client.query("unlisten catalog_change");
        client.release();
      },
    };
  }

  it("is notified when a catalog write commits and when a publish passes", async () => {
    const channel = await listening();
    const id = `dataset:keeper_notice_${String(Date.now())}`;
    try {
      // A catalog sync's write, as the api's role reads it after commit.
      const written = channel.next();
      await migrator.query(
        `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
         values ($1, 'dataset', 'semantic', $1, '{}'::jsonb, $1, array[$1])`,
        [id],
      );
      expect(await written).toBe(true);

      // A publish: its passed step and the lineage rows of its run.
      const published = channel.next();
      const { drop } = await serveFlaggedRun(migrator);
      try {
        expect(await published).toBe(true);
      } finally {
        await drop();
      }
    } finally {
      await migrator.query("delete from catalog_node where id = $1", [id]);
      await channel.close();
    }
  });
});
