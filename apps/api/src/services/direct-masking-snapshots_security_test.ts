import pg from "pg";
import { afterAll, expect, it, vi } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import {
  catalogTagPolicies,
  dimensionTags,
  recheckStoredMasking,
  STORED_RESULT_REFUSAL,
  StoredMaskingChanged,
} from "./query-masking.js";
import { narrowFields, narrowMasking } from "./narrow-masking.js";
import { unavailable } from "./service-error.js";

/**
 * A stored answer's recheck and a record's narrow decide policy tags from
 * several catalog reads. Read apart, a catalog sync committing between them
 * can leave a field with the tags of neither catalog: shown in the clear
 * although both the old and the new catalog mask it. Each read takes one
 * repeatable-read snapshot and gives its connection back before Cerbos.
 */
const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({
  connectionString: roleUrl("api_rw"),
  application_name: "direct-mask-reader",
  max: 1,
});
// pg_stat_activity shows a session's transaction only to its own role.
const watcher = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 1 });
const cerbos = createAuthorizer(cerbosUrl());
const viewer: Principal = {
  kind: "person",
  id: "direct-masking-viewer",
  client_id: null,
  via: "api",
  roles: ["viewer"],
  attributes: {},
};
afterAll(() => Promise.all([api.end(), watcher.end(), owner.end()]));

it.each(["stored", "narrow"])(
  "keeps committed tag placement consistent for a %s read and releases its snapshot before authorization",
  async (path) => {
    const field = "direct_snapshot.customer";
    const column = `dbt_column:${field}`;
    const dimension = `dimension:${field}`;
    const { run, drop } = await serveFlaggedRun(
      owner,
      {},
      {
        catalogColumns: false,
        columns: { [column]: { tags: ["pii"], relation: "direct_snapshot" } },
      },
    );
    const writer = await owner.connect();
    let checked = 0;
    const authorizer: Authorizer = {
      ...cerbos,
      async authorize(...args) {
        const held = await watcher.query<{
          seen: boolean;
          active: boolean;
        }>(
          "select count(*) > 0 as seen, bool_or(xact_start is not null) as active from pg_stat_activity where application_name='direct-mask-reader'",
        );
        // The reader's session is visible, and holds no transaction.
        expect(held.rows[0]).toEqual({ seen: true, active: false });
        checked += 1;
        return cerbos.authorize(...args);
      },
    };
    const read = async () => {
      if (path === "stored") {
        try {
          return (
            (
              await recheckStoredMasking({
                db: api,
                authorizer,
                principal: viewer,
                stored: null,
                columns: [],
                refusal: STORED_RESULT_REFUSAL,
                unavailable,
              })
            )?.masked ?? []
          );
        } catch (error) {
          if (!(error instanceof StoredMaskingChanged)) throw error;
          return error.audit.masked;
        }
      }
      const result = await narrowMasking(
        {
          db: api,
          authorizer,
          policies: catalogTagPolicies(api),
          key: undefined,
        },
        viewer,
        (db) => narrowFields(db, [field], null),
      );
      return result?.audit.masked ?? [];
    };
    try {
      await writer.query(
        "insert into catalog_node(id,kind,layer,name,attrs) values ($1,'dbt_column','mart','customer','{}'),($2,'dimension','semantic','customer','{}')",
        [column, dimension],
      );
      await writer.query(
        "insert into catalog_edge(child_id,parent_id,level,edge_type) values ($1,$2,'column','reads')",
        [dimension, column],
      );
      expect(await read()).toEqual(["pii"]);
      // Pause the read between the catalog's nodes and the served run's
      // column tags, then commit a sync that moves pii from the run's
      // declaration onto the catalog node: before and after, pii applies.
      await writer.query("begin");
      await writer.query(
        "lock table policy_tag_lineage_flag in access exclusive mode",
      );
      const pending = read();
      try {
        await vi.waitFor(
          async () => {
            const waiting = await writer.query<{ blocked: boolean }>(
              "select exists(select from pg_stat_activity where application_name='direct-mask-reader' and pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked",
            );
            expect(waiting.rows[0]?.blocked).toBe(true);
          },
          { timeout: 15_000, interval: 50 },
        );
        await writer.query(
          `update catalog_node set attrs='{"policy_tags":["pii"]}' where id=$1`,
          [column],
        );
        await writer.query(
          "update policy_tag_lineage_column set tags='[]' where run_id=$1 and node_id=$2",
          [run, column],
        );
        await writer.query("commit");
      } finally {
        await writer.query("rollback");
        await Promise.allSettled([pending]);
      }
      // The paused read saw the catalog before the sync, whole.
      expect(await pending).toEqual(["pii"]);
      expect(await read()).toEqual(["pii"]);
      // Every read asked Cerbos, each with its snapshot already closed.
      expect(checked).toBe(3);
    } finally {
      await writer.query("rollback");
      await writer.query("delete from catalog_node where id=any($1::text[])", [
        [dimension, column],
      ]);
      writer.release();
      await drop();
    }
  },
);

// The catalog links a dimension without a definition to the column of its own
// name (stack/runner catalog/semantic.py), as it links one that names it.
it("locks a dimension by the column its edge names, and one without an edge by any lock", async () => {
  const id = (name: string) => `direct_lock.${name}`;
  const { drop } = await serveFlaggedRun(
    owner,
    {
      [`dbt_column:${id("locked")}`]: {
        pii: { code: "untraced", origin: "raw.people.email", suggestion: "-" },
      },
    },
    {
      catalogColumns: false,
      columns: Object.fromEntries(
        ["locked", "open", "tagged"].map((name) => [
          `dbt_column:${id(name)}`,
          { tags: name === "tagged" ? ["pii"] : [], relation: "direct_lock" },
        ]),
      ),
    },
  );
  const names = ["locked", "open", "tagged", "unlinked"];
  const nodes = names.flatMap((name) => [
    { id: `dimension:${id(name)}`, kind: "dimension", layer: "semantic" },
    ...(name === "unlinked"
      ? []
      : [{ id: `dbt_column:${id(name)}`, kind: "dbt_column", layer: "mart" }]),
  ]);
  try {
    for (const node of nodes)
      await owner.query(
        "insert into catalog_node(id,kind,layer,name,attrs) values ($1,$2,$3,$1,'{}')",
        [node.id, node.kind, node.layer],
      );
    for (const name of names.slice(0, 3))
      await owner.query(
        "insert into catalog_edge(child_id,parent_id,level,edge_type) values ($1,$2,'column','reads')",
        [`dimension:${id(name)}`, `dbt_column:${id(name)}`],
      );
    const read = await dimensionTags(api, names.map(id));
    const of = (name: string) => read?.get(id(name));
    expect(of("locked")?.lineage).toMatchObject({ tag: "pii" });
    expect(of("open")).toMatchObject({ tags: [] });
    expect(of("open")).not.toHaveProperty("lineage");
    // A tag only the served run declares reaches the dimension too.
    expect(of("tagged")).toMatchObject({ tags: ["pii"] });
    expect(of("tagged")).not.toHaveProperty("lineage");
    expect(of("unlinked")?.lineage).toMatchObject({ tag: "pii" });
  } finally {
    await owner.query("delete from catalog_node where id=any($1::text[])", [
      nodes.map((node) => node.id),
    ]);
    await drop();
  }
});
