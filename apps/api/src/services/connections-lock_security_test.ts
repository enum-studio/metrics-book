import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { accessWith } from "../../test/access.js";
import { createOwnActions } from "./admin-action.js";
import { createConnections } from "./connections.js";

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const pool = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 1 });
afterAll(() => Promise.all([owner.end(), pool.end()]));

it("signs out without waiting for another person's access change", async () => {
  const id = randomUUID();
  await owner.query(
    "insert into \"user\"(id,name,email,provider) values($1,'Independent sign-out',$2,'dev')",
    [id, `${id}@example.com`],
  );
  await owner.query(
    "insert into session(id,user_id,token,updated_at,expires_at) values($1,$2,$1,now(),now()+interval '1 day')",
    [id, id],
  );
  const bounded = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    statement_timeout: 30_000,
    lock_timeout: 500,
  });
  const blocker = await owner.connect();
  try {
    await blocker.query("begin");
    await blocker.query("select lock_access_state()");
    const service = createConnections({
      pool: bounded,
      access: accessWith(),
      act: createOwnActions(signInAudit),
    });
    expect(
      await service.signOut(
        {
          kind: "person",
          id,
          roles: ["viewer"],
          attributes: {},
          via: "browser",
          client_id: null,
          connection: { kind: "session", id },
        },
        randomUUID(),
      ),
    ).toEqual({ signed_out: true });
    expect(
      (await owner.query("select id from session where user_id=$1", [id])).rows,
    ).toEqual([]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    await bounded.end();
    await owner.query('delete from "user" where id=$1', [id]);
  }
});

it("serializes sign-out with changes to the same person", async () => {
  const id = randomUUID();
  await owner.query(
    "insert into \"user\"(id,name,email,provider) values($1,'Lock test',$2,'dev')",
    [id, `${id}@example.com`],
  );
  await owner.query(
    "insert into session(id,user_id,token,updated_at,expires_at) values($1,$2,$1,now(),now()+interval '1 day')",
    [id, id],
  );
  const backend = (
    await pool.query<{ pid: number }>("select pg_backend_pid() as pid")
  ).rows[0];
  if (!backend) throw new Error("Missing sign-out backend");
  const blocker = await owner.connect();
  let signingOut: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query('select id from "user" where id=$1 for update', [id]);
    const service = createConnections({
      pool,
      access: accessWith(),
      act: createOwnActions(signInAudit),
    });
    signingOut = service.signOut(
      {
        kind: "person",
        id,
        roles: ["viewer"],
        attributes: {},
        via: "browser",
        client_id: null,
        connection: { kind: "session", id },
      },
      randomUUID(),
    );
    let waiting = 0;
    const deadline = Date.now() + 2000;
    while (waiting === 0 && Date.now() < deadline) {
      waiting =
        (
          await blocker.query<{ count: number }>(
            "select count(*)::int as count from pg_locks where pid=$1 and not granted",
            [backend.pid],
          )
        ).rows[0]?.count ?? 0;
    }
    expect(waiting).toBe(1);
    await blocker.query('select id from "user" where id=$1 for update nowait', [
      id,
    ]);
    await blocker.query(
      "update \"user\" set name='Changed identity' where id=$1",
      [id],
    );
    await blocker.query("commit");
    expect(await signingOut).toEqual({ signed_out: true });
    expect(
      (await owner.query("select id from session where user_id=$1", [id])).rows,
    ).toEqual([]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    if (signingOut) await signingOut;
    await owner.query('delete from "user" where id=$1', [id]);
  }
});
