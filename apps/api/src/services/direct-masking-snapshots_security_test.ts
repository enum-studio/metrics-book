import pg from "pg";
import { afterAll, expect, it, vi } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { catalogTagPolicies, recheckStoredMasking, STORED_RESULT_REFUSAL, StoredMaskingChanged } from "./query-masking.js";
import { narrowMasking } from "./narrow-masking.js";
import { unavailable } from "./service-error.js";

const owner = new pg.Pool({connectionString: roleUrl("migrator")});
const api = new pg.Pool({connectionString: roleUrl("api_rw"), application_name: "direct-mask-reader", max:1});
const cerbos = createAuthorizer(cerbosUrl());
const viewer: Principal = {kind:"person",id:"direct-masking-viewer",client_id:null,via:"api",roles:["viewer"],attributes:{}};
afterAll(() => Promise.all([api.end(), owner.end()]));

it.each(["stored", "narrow"])("keeps committed tag placement consistent for a %s read and releases its snapshot before authorization", async (path) => {
  const field = "direct_snapshot.customer";
  const column = `dbt_column:${field}`;
  const dimension = `dimension:${field}`;
  const {run, drop} = await serveFlaggedRun(owner, {}, { catalogColumns:false, columns: { [column]: {tags:["pii"],relation:"direct_snapshot"} } });
  const writer = await owner.connect();
  const authorizer: Authorizer = { ...cerbos, async authorize(...args) {
    const held = await owner.query<{active:boolean}>("select exists(select from pg_stat_activity where application_name='direct-mask-reader' and xact_start is not null) as active");
    expect(held.rows[0]?.active).toBe(false);
    return cerbos.authorize(...args);
  }};
  const read = async () => {
    if (path === "stored") {
      try {
        return (await recheckStoredMasking({db:api,authorizer,principal:viewer,stored:null,columns:[],refusal:STORED_RESULT_REFUSAL,unavailable}))?.masked ?? [];
      } catch (error) {
        if (!(error instanceof StoredMaskingChanged)) throw error;
        return error.audit.masked;
      }
    }
    const result = await narrowMasking({db:api,authorizer,policies:catalogTagPolicies(api),key:undefined}, viewer, new Map([[field,[field]]]));
    return result?.audit.masked ?? [];
  };
  try {
    await writer.query("insert into catalog_node(id,kind,layer,name,attrs) values ($1,'dbt_column','mart','customer','{}'),($2,'dimension','semantic','customer','{}')",[column,dimension]);
    await writer.query("insert into catalog_edge(child_id,parent_id,level,edge_type) values ($1,$2,'column','reads')",[dimension,column]);
    expect(await read()).toEqual(["pii"]);
    // Pause the read between the catalog projection and the run's column tags.
    await writer.query("begin");
    await writer.query("lock table policy_tag_lineage_flag in access exclusive mode");
    const pending = read();
    try {
      await vi.waitFor(async () => {
        const waiting = await writer.query<{blocked:boolean}>("select exists(select from pg_stat_activity where application_name='direct-mask-reader' and pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked");
        expect(waiting.rows[0]?.blocked).toBe(true);
      });
      await writer.query(`update catalog_node set attrs='{"policy_tags":["pii"]}' where id=$1`,[column]);
      await writer.query("update policy_tag_lineage_column set tags='[]' where run_id=$1 and node_id=$2",[run,column]);
      await writer.query("commit");
    } finally {
      await writer.query("rollback");
      await Promise.allSettled([pending]);
    }
    expect(await pending).toEqual(["pii"]);
    expect(await read()).toEqual(["pii"]);
  } finally {
    await writer.query("rollback");
    await writer.query("delete from catalog_node where id=any($1::text[])",[[dimension,column]]);
    writer.release();
    await drop();
  }
});
