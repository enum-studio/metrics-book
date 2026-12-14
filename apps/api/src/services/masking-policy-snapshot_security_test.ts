import pg from "pg";
import { afterAll, expect, it, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { readRunsInForce } from "./lineage-flags.js";
import type { PlanTags } from "../semantic/masked-plan.js";
import { planProofsRun, provedPlan } from "./plan-proofs.js";
import { createPlacementReader } from "./query-masking.js";

// A query masks by the policies its tag catalog read in the snapshot of its
// placement digest (threat model: "A query masks by the policies its digest
// covers"). These prove it on real Postgres: a kept catalog's policies follow
// every committed policy write, and a policy committed while a catalog is
// being read never mixes into that catalog.

const db = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => Promise.all([db.end(), api.end()]));

const nullMask = { mask: "null", aggregates: "allowed" };
const denyMask = { mask: "deny", aggregates: "deny" };

async function taggedColumn(name: string, tag: string) {
  const column = `dbt_column:${name}.customer`;
  const policy = `policy_tag:${tag}`;
  const served = await serveFlaggedRun(
    db,
    {},
    { catalogColumns: false, columns: { [column]: { tags: [tag] } } },
  );
  await db.query(
    `insert into catalog_node(id,kind,layer,name,attrs) values
     ($1,'policy_tag','semantic',$2,jsonb_build_object('name',$2::text,'description','Customer',
       'applies_when','At source','examples','[]'::jsonb,'mask','null','aggregates','allowed'))`,
    [policy, tag],
  );
  const setPolicy = (attrs: object, client: pg.ClientBase | pg.Pool = db) =>
    client.query(
      "update catalog_node set attrs=attrs || $2::jsonb where id=$1",
      [policy, JSON.stringify(attrs)],
    );
  return {
    ...served,
    setPolicy,
    cleanup: async () => {
      await db.query("delete from catalog_node where id=$1", [policy]);
      await served.drop();
    },
  };
}

it("keeps a catalog's policies only while no policy write commits", async () => {
  const tag = "snapshot_kept";
  const { setPolicy, cleanup } = await taggedColumn("snapshot_kept", tag);
  const writer = await db.connect();
  try {
    const placements = createPlacementReader(api);
    const runs = await readRunsInForce(api);
    const read = () => placements("orders", runs);
    const first = await read();
    expect(first.policies.get(tag)).toMatchObject(nullMask);
    expect(await read()).toBe(first);

    // An uncommitted policy write leaves the kept catalog current.
    await writer.query("begin");
    await setPolicy(denyMask, writer);
    expect(await read()).toBe(first);
    await writer.query("rollback");

    // A committed one replaces it: the next query masks by the new policy,
    // under a new digest.
    await setPolicy(denyMask);
    const tightened = await read();
    expect(tightened).not.toBe(first);
    expect(tightened.policies.get(tag)).toMatchObject(denyMask);
    expect(tightened.digest).not.toBe(first.digest);

    // And back: the policies and the digest are the first catalog's again.
    await setPolicy(nullMask);
    const restored = await read();
    expect(restored.policies.get(tag)).toMatchObject(nullMask);
    expect(restored.digest).toBe(first.digest);
  } finally {
    await writer.query("rollback");
    writer.release();
    await cleanup();
  }
});

it("never masks by a policy committed after the catalog's snapshot", async () => {
  const tag = "snapshot_race";
  const { setPolicy, cleanup } = await taggedColumn("snapshot_race", tag);
  const writer = await db.connect();
  const reader = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 1,
    application_name: "policy-snapshot",
  });
  try {
    const placements = createPlacementReader(reader);
    const runs = await readRunsInForce(reader);
    const read = () => placements("orders", runs);
    const before = await read();
    expect(before.policies.get(tag)).toMatchObject(nullMask);

    // A committed write makes the next read a miss. Stop that read after it
    // has taken its snapshot and read catalog_node, before it reads the
    // served run's flags and, last, the policies.
    await db.query("update catalog_node set attrs=attrs where id=$1", [
      `policy_tag:${tag}`,
    ]);
    const holder = await writer.query<{ pid: number }>(
      "select pg_backend_pid() as pid",
    );
    await writer.query("begin");
    await writer.query(
      "lock table policy_tag_lineage_flag in access exclusive mode",
    );
    const pending = read();
    try {
      // Polled on its own connection: a transaction sees pg_stat_activity
      // as it was at its first read of it.
      await vi.waitFor(
        async () => {
          const blocked = await db.query<{ waiting: boolean }>(
            `select exists(select from pg_stat_activity where application_name='policy-snapshot'
             and $1::int=any(pg_blocking_pids(pid))) as waiting`,
            [holder.rows[0]?.pid],
          );
          expect(blocked.rows[0]?.waiting).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );
      // A catalog sync tightens the policy while the read waits.
      await setPolicy(denyMask, writer);
      await writer.query("commit");
    } finally {
      await writer.query("rollback");
      await Promise.allSettled([pending]);
    }
    const paused = await pending;
    // The paused read masks by the policy of its own snapshot, and its digest
    // is that policy's: never the newer policy under the older digest.
    expect(paused.policies.get(tag)).toMatchObject(nullMask);
    expect(paused.digest).toBe(before.digest);
    const after = await read();
    expect(after.policies.get(tag)).toMatchObject(denyMask);
    expect(after.digest).not.toBe(before.digest);
  } finally {
    await writer.query("rollback");
    writer.release();
    await reader.end();
    await cleanup();
  }
});

it("never serves a proof kept under a catalog a committed policy write replaced", async () => {
  const tag = "snapshot_proof";
  const { setPolicy, cleanup } = await taggedColumn("snapshot_proof", tag);
  try {
    const placements = createPlacementReader(api);
    const runs = await readRunsInForce(api);
    const read = () => placements("orders", runs);
    // The plan reads the tagged column of a relation the catalog cannot
    // name, so its tags come from byName, as query-masking builds them.
    const tagsOf = (catalog: Awaited<ReturnType<typeof read>>): PlanTags => {
      const policy = catalog.policies.get(tag);
      if (policy === undefined) throw new Error("no policy read");
      return {
        table: () => undefined,
        byName: catalog.byName,
        masked: new Map([[tag, policy]]),
        unmasked: new Set(),
      };
    };
    const plan = 'select "t"."customer" as c from marts.anywhere "t"';
    const proofs = async (catalog: Awaited<ReturnType<typeof read>>) => {
      const ran = planProofsRun();
      await provedPlan(catalog, plan, tagsOf(catalog), new Map());
      return planProofsRun() - ran;
    };
    const first = await read();
    expect(await proofs(first)).toBe(1);
    expect(await read()).toBe(first);
    expect(await proofs(first)).toBe(0);

    // A committed catalog write that leaves the policy as it was still makes a
    // new catalog, and its proofs start empty: the catalog is part of the key,
    // not only the policies hashed into it.
    await db.query("update catalog_node set attrs=attrs where id=$1", [
      `dbt_column:snapshot_proof.customer`,
    ]);
    const before = await read();
    expect(before).not.toBe(first);
    expect(before.policies.get(tag)).toEqual(first.policies.get(tag));
    expect(await proofs(before)).toBe(1);

    // A catalog sync denies the tag: the next read is a new catalog, and the
    // plan the old one proved is refused under it.
    await setPolicy(denyMask);
    const after = await read();
    expect(after).not.toBe(before);
    await expect(
      provedPlan(after, plan, tagsOf(after), new Map()),
    ).rejects.toMatchObject({ status: 403, code: "masked_field_denied" });
  } finally {
    await cleanup();
  }
});
