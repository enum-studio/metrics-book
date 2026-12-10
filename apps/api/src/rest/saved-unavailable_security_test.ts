import { DEFAULT_UI } from "../services/ui.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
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

// A saved or pinned item the person may no longer open answers one and the
// same "No longer available" card whether it is hidden from them or deleted
// from the project: the answers are byte for byte the same, so a person who
// lost something cannot watch whether it still exists. The card carries only
// what the person stored, and it keeps its place and its count.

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
async function read(who: Person, path: string) {
  const response = await from(app, `/api/v1/me/${path}`, {
    headers: { cookie: who.cookie, origin: BASE },
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return text;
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
  "shows a $kind the person may no longer open as one card, the same whether hidden or deleted",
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
    await migrator.query(
      "insert into pin(user_id,kind,target,saved_view_id,position) values($1,$2,$3::text,$4::uuid,0)",
      [me.id, item.kind, target, item.kind === "view" ? target : null],
    );
    if (item.kind !== "view")
      await migrator.query(
        "insert into saved_item(user_id,kind,target,folder_id,name) values($1,$2,$3,$4,'Kept for later')",
        [me.id, item.kind, target, box],
      );
    const hiddenPins = await read(me, "pins");
    const hiddenSaved = await read(me, "saved");
    try {
      await item.remove();
      expect(await read(me, "pins")).toBe(hiddenPins);
      expect(await read(me, "saved")).toBe(hiddenSaved);
    } finally {
      item.restore?.();
    }

    // The card: the name the person stored, no link, its place and count kept.
    const card = {
      kind: item.kind,
      target,
      href: null,
      link_target: null,
      state: "moved_or_removed",
    };
    expect(JSON.parse(hiddenPins)).toMatchObject({
      items: [
        {
          ...card,
          position: 0,
          label: item.kind === "view" ? "Old Nordics" : target,
        },
      ],
    });
    const saved = JSON.parse(hiddenSaved) as {
      folders: { id: string; count: number }[];
      pinned_count: number;
    };
    expect(saved.pinned_count).toBe(1);
    if (item.kind !== "view") {
      expect(saved).toMatchObject({
        items: [
          {
            ...card,
            folder_id: box,
            label: "Kept for later",
            name: "Kept for later",
            block: null,
          },
        ],
      });
      expect(saved.folders.find(({ id }) => id === box)?.count).toBe(1);
    }
    expect(hiddenPins + hiddenSaved).not.toContain("Secret label");
  },
);

const z = (result: pg.QueryResult<{ id: string }>) => {
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error("Missing row");
  return id;
};
