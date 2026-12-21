import { DEFAULT_UI } from "../services/ui.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BASE,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { createApp } from "../app.js";
import type { Authorizer } from "../access/authorize.js";
import type { Report } from "../access/report-catalog.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createPins, createTargetResolver } from "../services/pins.js";
import { createSaved } from "../services/saved.js";
import { createSavedPrune } from "../services/saved-prune.js";

// A saved or pinned item the person may no longer open is in no answer of
// theirs, whether it is hidden from them or deleted from the project: not
// listed, counted, in the state route, removable or movable. The answers are
// byte for byte the same in both cases, and stay so once the cleanup deletes
// the rows of what the project no longer has, so a person who lost something
// cannot watch whether it still exists.

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const tag = randomUUID().slice(0, 8);
const open = `su_vis_${tag}`;
/** A dataset no reader may see. */
const closed = `su_hid_${tag}`;
let datasets = [open, closed];
/** The resources the authorizer refuses: the closed dataset and its reports. */
const denied = new Set<string>([closed]);
const reports = new Map<string, Report>();
const authorizer: Authorizer = {
  hasAdminPermission: () => Promise.resolve(false),
  authorize: (_principal, _action, resources) =>
    Promise.resolve(resources.map(({ id }) => !denied.has(id))),
};
const resolve = createTargetResolver({
  ui: DEFAULT_UI,
  pool,
  authorizer,
  catalog: {
    names: () => datasets,
    attributes: () => Promise.resolve(datasetAttributes([])),
  },
  reports,
  // sales/old is never among the pages a reader may open, hidden or deleted.
  linkPages: () =>
    Promise.resolve([{ path: "sales/overview", title: "Sales overview" }]),
});
/**
 * The commit the api serves, and a passed catalog sync of it, started after
 * every other in this worker's database (fixtures set 2100) so it is the
 * latest.
 */
const sha = "c".repeat(40);
const prune = createSavedPrune({
  pool,
  gitSha: sha,
  served: {
    datasets: () => datasets,
    reports: () => [...reports.keys()],
    pages: () => ["sales/overview"],
  },
});
let sync = "";
beforeAll(async () => {
  const { rows } = await migrator.query<{ id: string }>(
    "insert into catalog_sync(git_sha,status,started_at,finished_at) values($1,'passed','2200-01-01',now()) returning id",
    [sha],
  );
  sync = rows[0]?.id ?? "";
});
const built = build([]);
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "saved-unavailable",
  pins: createPins({ pool, audit, resolve }),
  saved: createSaved({ pool, audit, resolve }),
  apiKeys: apiKeyRuntime(pool),
});
const nodes: string[] = [];
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1)", [nodes]);
  await migrator.query("delete from catalog_sync where id=$1", [sync]);
  await auditPool.end();
});

async function person() {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  return { cookie, id: session.user.id };
}
type Person = Awaited<ReturnType<typeof person>>;
async function call(who: Person, path: string, method = "GET", body?: object) {
  const response = await from(app, `/api/v1/me/${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      origin: BASE,
      ...(body && { "content-type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  return `${String(response.status)} ${await response.text()}`;
}
/**
 * Everything the person can learn of one stored target: their pins, their
 * saved items, the state route, and what unpinning, moving and removing it
 * answer. None of the writes may land: each must answer like a missing item.
 */
async function answers(who: Person, kind: string, target: string) {
  const query = `kind=${kind}&target=${encodeURIComponent(target)}`;
  return {
    pins: await call(who, "pins"),
    saved: await call(who, "saved"),
    state: await call(who, `saved/state?${query}`),
    unpin: await call(who, `pins?${query}`, "DELETE"),
    ...(kind !== "view" && {
      move: await call(who, "saved/items", "PATCH", {
        kind,
        target,
        index: 0,
      }),
      remove: await call(who, `saved/items?${query}`, "DELETE"),
      restore: await restoreNaming(who, kind, target),
    }),
  };
}
/**
 * A folder restore whose undo names the target at the root, where it is not:
 * the person wrote the undo themselves. It answers alike whatever became of
 * the target, and the folder it makes is deleted again so later answers stay
 * the same.
 */
async function restoreNaming(who: Person, kind: string, target: string) {
  const body = (answer: string) =>
    JSON.parse(answer.slice(answer.indexOf(" ") + 1)) as Record<
      string,
      unknown
    >;
  const made = body(
    await call(who, "saved/folders", "POST", {
      name: "Probe",
      parent_id: null,
    }),
  );
  const removed = body(
    await call(who, `saved/folders/${String(made.id)}`, "DELETE"),
  ) as { undo: { items: unknown[] } };
  const answer = await call(who, "saved/folders/restore", "POST", {
    undo: { ...removed.undo, items: [{ kind, target }] },
  });
  const result = body(answer) as {
    error?: string;
    restored?: boolean;
    folder?: { id: string; count: number };
  };
  if (result.folder !== undefined)
    await call(who, `saved/folders/${result.folder.id}`, "DELETE");
  return `${answer.slice(0, 3)} ${result.error ?? JSON.stringify({ restored: result.restored, count: result.folder?.count })}`;
}

/** A catalog row the closed dataset holds, as the catalog sync writes it. */
const node = (kind: string, layer: string, name: string, dataset?: string) => {
  const id = `${kind}:${name}:${tag}`;
  nodes.push(id);
  return {
    add: async () => {
      await migrator.query(
        `insert into catalog_node(id,kind,layer,name,label,dataset,datasets)
           values($1,$2,$3,$4,'Secret label',$5,array[$6])`,
        [id, kind, layer, name, dataset ?? null, closed],
      );
    },
    remove: async () => {
      await migrator.query("delete from catalog_node where id=$1", [id]);
    },
  };
};
const nothing = () => Promise.resolve();
const report = `su_${tag}.html`;
const cases: {
  kind: string;
  target: string;
  /** Makes it exist, hidden from the reader. */
  hide: () => Promise<void>;
  /** Deletes it from the project. */
  remove: () => Promise<void>;
  restore?: () => void;
}[] = [
  {
    kind: "metric",
    target: `${closed}.margin`,
    ...(() => {
      const row = node("metric", "semantic", "margin", closed);
      return { hide: row.add, remove: row.remove };
    })(),
  },
  {
    kind: "model",
    target: `su_model_${tag}`,
    ...(() => {
      const row = node("dbt_model", "mart", `su_model_${tag}`);
      return { hide: row.add, remove: row.remove };
    })(),
  },
  {
    kind: "term",
    target: `su_term_${tag}`,
    ...(() => {
      const row = node("term", "semantic", `su_term_${tag}`);
      return { hide: row.add, remove: row.remove };
    })(),
  },
  {
    kind: "source",
    target: `su_source_${tag}`,
    ...(() => {
      const row = node("source", "source", `su_source_${tag}`);
      return { hide: row.add, remove: row.remove };
    })(),
  },
  {
    kind: "dataset",
    target: closed,
    hide: nothing,
    remove: () => {
      datasets = [open];
      return nothing();
    },
    restore: () => {
      datasets = [open, closed];
    },
  },
  {
    kind: "report",
    target: report,
    hide: () => {
      reports.set(report, {
        path: report,
        label: "Secret label",
        audience: ["admin"],
        owner: "finance",
        datasets: [closed],
      } as unknown as Report);
      denied.add(`report:${report}`);
      return nothing();
    },
    remove: () => {
      reports.delete(report);
      return nothing();
    },
  },
  // Pages and views: the resolver is never told which pages exist, only
  // which the reader may open, so hiding and deleting look alike to it.
  { kind: "page", target: "sales/old", hide: nothing, remove: nothing },
  { kind: "view", target: "sales/old", hide: nothing, remove: nothing },
];

it.each(cases)(
  "leaves out a $kind the person may no longer open, the same whether hidden, deleted or cleaned up",
  async (item) => {
    const me = await person();
    const box = z(
      await migrator.query<{ id: string }>(
        "insert into saved_folder(user_id,name,position) values($1,'Box',0) returning id",
        [me.id],
      ),
    );
    await item.hide();
    // A view is pinned by its own id, and the person named it.
    const target =
      item.kind === "view"
        ? z(
            await migrator.query<{ id: string }>(
              "insert into saved_view(user_id,page_path,name,search_params) values($1,$2,'Old Nordics','{}') returning id",
              [me.id, item.target],
            ),
          )
        : item.target;
    // What the person reads before they keep anything of it.
    const unstored = await answers(me, item.kind, target);
    await migrator.query(
      "insert into pin(user_id,kind,target,saved_view_id,position) values($1,$2,$3::text,$4::uuid,0)",
      [me.id, item.kind, target, item.kind === "view" ? target : null],
    );
    if (item.kind !== "view")
      await migrator.query(
        "insert into saved_item(user_id,kind,target,folder_id,name) values($1,$2,$3,$4,'Kept for later')",
        [me.id, item.kind, target, box],
      );
    const hidden = await answers(me, item.kind, target);
    expect(hidden).toEqual(unstored);
    try {
      await item.remove();
      expect(await answers(me, item.kind, target)).toEqual(hidden);
      // Gone for everyone, its rows are deleted, and the person reads the same.
      expect(await prune.prune()).toMatchObject({ status: "pruned" });
      expect(await answers(me, item.kind, target)).toEqual(hidden);
    } finally {
      item.restore?.();
    }
    const left = await migrator.query<{ pins: number; items: number }>(
      `select (select count(*)::int from pin where user_id=$1) as pins,
              (select count(*)::int from saved_item where user_id=$1) as items`,
      [me.id],
    );
    expect(left.rows[0]).toEqual({ pins: 0, items: 0 });

    // Nothing of it in any answer: no item, no count, a folder kept empty.
    expect(JSON.parse(hidden.pins.slice(4))).toMatchObject({ items: [] });
    expect(JSON.parse(hidden.saved.slice(4))).toEqual({
      folders: [
        {
          id: box,
          name: "Box",
          parent_id: null,
          position: 0,
          count: 0,
        },
      ],
      items: [],
      pinned_count: 0,
    });
    expect(hidden.state).toBe(
      `200 ${JSON.stringify({ pinned: false, saved: false, folder_id: null })}`,
    );
    for (const write of [hidden.unpin, hidden.move, hidden.remove])
      if (write !== undefined)
        expect(JSON.parse(write.slice(4))).toMatchObject({
          error: "saved.target_unavailable",
        });
    // A restore whose undo names it ignores it, so it never refuses for it.
    if (hidden.restore !== undefined)
      expect(hidden.restore).toBe(
        `200 ${JSON.stringify({ restored: true, count: 0 })}`,
      );
    expect(Object.values(hidden).join()).not.toContain("Secret label");
  },
);

const z = (result: pg.QueryResult<{ id: string }>) => {
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error("Missing row");
  return id;
};
