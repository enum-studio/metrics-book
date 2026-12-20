import { DEFAULT_UI } from "../services/ui.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { z } from "zod";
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
import type { Principal } from "../access/principal.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createPins, createTargetResolver } from "../services/pins.js";
import { createSaved } from "../services/saved.js";

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const tag = randomUUID().slice(0, 8);
const visible = `sp_vis_${tag}`;
const hidden = `sp_hid_${tag}`;
// Decides like Cerbos would for a project whose `hidden` dataset nobody may see.
const authorizer: Authorizer = {
  hasAdminPermission: () => Promise.resolve(false),
  authorize: (_principal, _action, resources) =>
    Promise.resolve(resources.map(({ id }) => id !== hidden)),
};
const resolve = createTargetResolver({
  ui: DEFAULT_UI,
  pool,
  authorizer,
  catalog: {
    names: () => [visible, hidden],
    attributes: () => Promise.resolve(datasetAttributes([])),
  },
  reports: new Map(),
  linkPages: () =>
    Promise.resolve([{ path: "sales/overview", title: "Sales overview" }]),
});
const pins = createPins({ pool, audit, resolve });
const saved = createSaved({ pool, audit, resolve });
const built = build([]);
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "saved-pins",
  pins,
  saved,
  apiKeys: apiKeyRuntime(pool),
});
const metric = `${visible}.revenue`;
const secret = `${hidden}.margin`;
beforeAll(async () => {
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,label,dataset,datasets) values
       ($1,'metric','semantic','revenue','Revenue',$3,array[$3]),
       ($2,'metric','semantic','margin','Margin',$4,array[$4])`,
    [`metric:${metric}`, `metric:${secret}`, visible, hidden],
  );
});
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1)", [
    [`metric:${metric}`, `metric:${secret}`],
  ]);
  await auditPool.end();
});

type Sign = { cookie: string; id: string; principal: Principal };
async function person(): Promise<Sign> {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  return {
    cookie,
    id: session.user.id,
    principal: {
      kind: "person",
      id: session.user.id,
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    },
  };
}
function call(
  who: Sign,
  method: string,
  path: string,
  body?: unknown,
  origin = BASE,
) {
  return from(app, `/api/v1/me/${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      origin,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const q = (kind: string, target: string) =>
  `?kind=${encodeURIComponent(kind)}&target=${encodeURIComponent(target)}`;
async function ok(response: Response) {
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body as Record<string, unknown>;
}
async function refused(response: Response, status: number, code: string) {
  const body = z
    .object({ error: z.string(), field: z.string().nullable() })
    .loose()
    .parse(await response.json());
  expect(response.status, JSON.stringify(body)).toBe(status);
  expect(body.error).toBe(code);
  return body;
}
const readPins = async (who: Sign) =>
  z
    .object({
      items: z.array(
        z.object({
          kind: z.string(),
          target: z.string(),
          position: z.number(),
          label: z.string(),
          href: z.string().nullable(),
          state: z.string(),
        }),
      ),
      revision: z.string(),
    })
    .parse(await ok(await call(who, "GET", "pins")));
const readSaved = async (who: Sign) =>
  z
    .object({
      folders: z.array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          parent_id: z.uuid().nullable(),
          position: z.number(),
          count: z.number(),
        }),
      ),
      items: z.array(
        z.object({
          kind: z.string(),
          target: z.string(),
          folder_id: z.uuid().nullable(),
          position: z.number(),
          label: z.string(),
          href: z.string().nullable(),
          state: z.string(),
        }),
      ),
      pinned_count: z.number(),
    })
    .parse(await ok(await call(who, "GET", "saved")));
const folder = async (who: Sign, name: string, parent_id: string | null) =>
  z
    .object({ id: z.uuid() })
    .parse(
      await ok(await call(who, "POST", "saved/folders", { name, parent_id })),
    ).id;

it("requires a credential on every pin and saved route", async () => {
  for (const [method, path] of [
    ["GET", "pins"],
    ["POST", "pins"],
    ["PUT", "pins"],
    ["DELETE", "pins"],
    ["GET", "saved"],
    ["GET", "saved/state"],
    ["POST", "saved/folders"],
    ["POST", "saved/folders/restore"],
    ["PATCH", `saved/folders/${randomUUID()}`],
    ["DELETE", `saved/folders/${randomUUID()}`],
    ["PUT", "saved/items"],
    ["DELETE", "saved/items"],
  ] as const)
    expect(
      (
        await from(app, `/api/v1/me/${path}`, {
          method,
          headers: { origin: BASE, "content-type": "application/json" },
          body: ["GET", "DELETE"].includes(method) ? undefined : "{}",
        })
      ).status,
      `${method} ${path}`,
    ).toBe(401);
});

it("pins, orders and unpins, resolving labels and links", async () => {
  const me = await person();
  expect(
    await ok(
      await call(me, "POST", "pins", { kind: "metric", target: metric }),
    ),
  ).toMatchObject({ changed: true, count: 1 });
  expect(
    await ok(
      await call(me, "POST", "pins", { kind: "metric", target: metric }),
    ),
  ).toMatchObject({ changed: false, count: 1 });
  await ok(
    await call(me, "POST", "pins", { kind: "page", target: "sales/overview" }),
  );
  await ok(
    await call(me, "POST", "pins", { kind: "dataset", target: visible }),
  );
  const before = await readPins(me);
  expect(before.items).toMatchObject([
    {
      kind: "metric",
      target: metric,
      label: "Revenue",
      state: "ok",
      href: `/catalog/metrics/${visible}/revenue`,
    },
    {
      kind: "page",
      label: "Sales overview",
      href: "/pages/sales/overview",
      state: "ok",
    },
    { kind: "dataset", label: visible, state: "ok" },
  ]);
  const pick = (index: number) => {
    const item = before.items[index];
    if (!item) throw new Error("Missing pin");
    return { kind: item.kind, target: item.target };
  };
  const order = [pick(2), pick(0), pick(1)];
  await ok(await call(me, "PUT", "pins", { order, revision: before.revision }));
  const after = await readPins(me);
  expect(after.items.map(({ kind }) => kind)).toEqual([
    "dataset",
    "metric",
    "page",
  ]);
  expect(after.items.map(({ position }) => position)).toEqual([0, 1, 2]);
  // A stale revision refuses and changes nothing.
  const stale = await refused(
    await call(me, "PUT", "pins", {
      order: order.slice().reverse(),
      revision: before.revision,
    }),
    409,
    "pins.revision_conflict",
  );
  expect(stale).toMatchObject({ field: "revision", value: after.revision });
  expect((await readPins(me)).items.map(({ kind }) => kind)).toEqual([
    "dataset",
    "metric",
    "page",
  ]);
  await refused(
    await call(me, "PUT", "pins", {
      order: [order[0], order[0]],
      revision: after.revision,
    }),
    400,
    "pins.order_invalid",
  );
  await ok(await call(me, "DELETE", `pins${q("metric", metric)}`));
  expect((await readPins(me)).items.map(({ kind }) => kind)).toEqual([
    "dataset",
    "page",
  ]);
  await refused(
    await call(me, "DELETE", `pins${q("metric", metric)}`),
    404,
    "saved.target_unavailable",
  );
});

it("answers a hidden target exactly like a missing one, and leaves out a hidden pin like a deleted one", async () => {
  const me = await person();
  const hiddenAnswer = await call(me, "POST", "pins", {
    kind: "metric",
    target: secret,
  });
  const missingAnswer = await call(me, "POST", "pins", {
    kind: "metric",
    target: `${visible}.nothing`,
  });
  expect(hiddenAnswer.status).toBe(404);
  expect(await hiddenAnswer.text()).toBe(await missingAnswer.text());
  const savedHidden = await call(me, "PUT", "saved/items", {
    kind: "metric",
    target: secret,
    folder_id: null,
  });
  const savedMissing = await call(me, "PUT", "saved/items", {
    kind: "metric",
    target: `${visible}.nothing`,
    folder_id: null,
  });
  expect(savedHidden.status).toBe(404);
  expect(await savedHidden.text()).toBe(await savedMissing.text());

  // Access taken away after the fact: the rows stay, and a hidden one is
  // left out like a deleted one, from the list, the counts and the revision.
  const gone = `${visible}.removed`;
  const box = await folder(me, "Box", null);
  await ok(
    await call(me, "PUT", "saved/items", {
      kind: "metric",
      target: metric,
      folder_id: box,
    }),
  );
  await ok(await call(me, "POST", "pins", { kind: "metric", target: metric }));
  const alone = await readPins(me);
  const aloneSaved = await readSaved(me);
  // The hidden and the deleted one go before it, so its place must not count them.
  await migrator.query("update pin set position=2 where user_id=$1", [me.id]);
  await migrator.query("update saved_item set position=2 where user_id=$1", [
    me.id,
  ]);
  await migrator.query(
    `insert into pin(user_id,kind,target,position) values($1,'metric',$2,0),($1,'metric',$3,1)`,
    [me.id, secret, gone],
  );
  await migrator.query(
    `insert into saved_item(user_id,kind,target,folder_id,position) values($1,'metric',$2,$4,0),($1,'metric',$3,$4,0)`,
    [me.id, secret, gone, box],
  );
  const listed = await readPins(me);
  expect(listed).toEqual(alone);
  expect(listed.items).toMatchObject([
    { target: metric, position: 0, state: "ok" },
  ]);
  const all = await readSaved(me);
  expect(all).toEqual(aloneSaved);
  expect(all.items.map(({ target, position }) => [target, position])).toEqual([
    [metric, 0],
  ]);
  expect(all.folders.find(({ id }) => id === box)?.count).toBe(1);
  expect(all.pinned_count).toBe(1);
  expect(JSON.stringify([listed, all])).not.toContain("Margin");
  // A reorder keeps the pins the person cannot see, after the ones they can.
  await ok(
    await call(me, "PUT", "pins", {
      order: [{ kind: "metric", target: metric }],
      revision: listed.revision,
    }),
  );
  expect(
    (
      await migrator.query(
        "select target from pin where user_id=$1 order by position",
        [me.id],
      )
    ).rows.map((row: { target: string }) => row.target),
  ).toEqual([metric, secret, gone]);
  // Naming one in a reorder is refused like naming a pin one never had.
  await refused(
    await call(me, "PUT", "pins", {
      order: [{ kind: "metric", target: secret }],
      revision: listed.revision,
    }),
    400,
    "pins.order_invalid",
  );
});

it("leaves out a saved page or view on a hidden page like one on a deleted page", async () => {
  const me = await person();
  const box = await folder(me, "Pages", null);
  // sales/old is in the project but no reader may open it; sales/gone was
  // deleted from it. Each has a saved view, a pin and a saved item.
  const views = await migrator.query<{ id: string; page_path: string }>(
    "insert into saved_view(user_id,page_path,name,search_params) values($1,'sales/old','Old Nordics','{}'),($1,'sales/gone','Gone Nordics','{}') returning id, page_path",
    [me.id],
  );
  const viewOf = (path: string) =>
    views.rows.find((row) => row.page_path === path)?.id ?? "";
  await migrator.query(
    `insert into pin(user_id,kind,target,saved_view_id,position) values
       ($1,'page','sales/old',null,0),($1,'view',$2::text,$2::uuid,1),
       ($1,'page','sales/gone',null,2),($1,'view',$3::text,$3::uuid,3),
       ($1,'page','sales/overview',null,4)`,
    [me.id, viewOf("sales/old"), viewOf("sales/gone")],
  );
  await migrator.query(
    `insert into saved_item(user_id,kind,target,folder_id) values($1,'page','sales/old',$2),($1,'page','sales/gone',$2),($1,'page','sales/overview',$2)`,
    [me.id, box],
  );
  // Both are left out alike, so whether a page one lost still exists cannot
  // be watched from outside it.
  const listed = await readPins(me);
  expect(
    listed.items.map(({ label, state, href, position }) => [
      label,
      state,
      href,
      position,
    ]),
  ).toEqual([["Sales overview", "ok", "/pages/sales/overview", 0]]);
  const all = await readSaved(me);
  expect(
    all.items.map(({ target, state, position }) => [target, state, position]),
  ).toEqual([["sales/overview", "ok", 0]]);
  expect(all.folders.find(({ id }) => id === box)?.count).toBe(1);
  expect(all.pinned_count).toBe(1);
});

it("pins a saved view of one's own and refuses another person's", async () => {
  const me = await person();
  const other = await person();
  const view = await migrator.query<{ id: string }>(
    "insert into saved_view(user_id,page_path,name,search_params) values($1,'sales/overview','Nordics','{\"country\":[\"DK\",\"SE\"]}') returning id",
    [me.id],
  );
  const id = view.rows[0]?.id ?? "";
  await ok(await call(me, "POST", "pins", { kind: "view", target: id }));
  expect((await readPins(me)).items).toMatchObject([
    {
      kind: "view",
      label: "Nordics",
      href: "/pages/sales/overview?country=DK&country=SE",
      state: "ok",
    },
  ]);
  await refused(
    await call(other, "POST", "pins", { kind: "view", target: id }),
    404,
    "saved.target_unavailable",
  );
  await refused(
    await call(me, "POST", "pins", { kind: "view", target: "not-a-uuid" }),
    400,
    "invalid_body",
  );
});

it("caps pins at 50 with pins.limit", async () => {
  const me = await person();
  await migrator.query(
    "insert into pin(user_id,kind,target,position) select $1,'dataset','d'||g,g from generate_series(1,50) g",
    [me.id],
  );
  const body = await refused(
    await call(me, "POST", "pins", { kind: "metric", target: metric }),
    409,
    "pins.limit",
  );
  expect(body).toMatchObject({ field: "pins", value: 50 });
});

it("keeps folders three deep, unique and acyclic, and files items", async () => {
  const me = await person();
  const a = await folder(me, "A", null);
  const b = await folder(me, "B", a);
  const c = await folder(me, "C", b);
  await refused(
    await call(me, "POST", "saved/folders", { name: "D", parent_id: c }),
    409,
    "saved.depth",
  );
  await refused(
    await call(me, "POST", "saved/folders", { name: "A", parent_id: null }),
    409,
    "saved.name_taken",
  );
  await refused(
    await call(me, "PATCH", `saved/folders/${a}`, { parent_id: c }),
    409,
    "saved.cycle",
  );
  await refused(
    await call(me, "POST", "saved/folders", { name: " ", parent_id: null }),
    400,
    "invalid_input",
  );
  const renamed = await ok(
    await call(me, "PATCH", `saved/folders/${c}`, { name: "Cee", position: 4 }),
  );
  expect(renamed).toMatchObject({ name: "Cee", position: 4, parent_id: b });

  await ok(
    await call(me, "PUT", "saved/items", {
      kind: "metric",
      target: metric,
      folder_id: c,
    }),
  );
  expect(
    await ok(
      await call(me, "PUT", "saved/items", {
        kind: "metric",
        target: metric,
        folder_id: c,
      }),
    ),
  ).toMatchObject({ changed: false });
  expect(
    await ok(
      await call(me, "PUT", "saved/items", {
        kind: "metric",
        target: metric,
        folder_id: a,
      }),
    ),
  ).toMatchObject({ changed: true });
  await ok(await call(me, "POST", "pins", { kind: "metric", target: metric }));
  expect(
    await ok(await call(me, "GET", `saved/state${q("metric", metric)}`)),
  ).toEqual({ pinned: true, saved: true, folder_id: a });
  expect(
    await ok(
      await call(me, "GET", `saved/state${q("page", "sales/overview")}`),
    ),
  ).toEqual({ pinned: false, saved: false, folder_id: null });
  const all = await readSaved(me);
  expect(all.folders.map(({ name, count }) => [name, count])).toEqual([
    ["A", 1],
    ["B", 0],
    ["Cee", 0],
  ]);
  await ok(await call(me, "DELETE", `saved/items${q("metric", metric)}`));
  await refused(
    await call(me, "DELETE", `saved/items${q("metric", metric)}`),
    404,
    "saved.target_unavailable",
  );
});

it("deletes a folder into its parent and restores it, or refuses cleanly", async () => {
  const me = await person();
  const top = await folder(me, "Top", null);
  const mid = await folder(me, "Mid", top);
  const leaf = await folder(me, "Leaf", mid);
  await ok(
    await call(me, "PUT", "saved/items", {
      kind: "metric",
      target: metric,
      folder_id: mid,
    }),
  );
  const removed = z
    .object({
      removed: z.literal(true),
      undo: z.looseObject({
        folder: z.looseObject({ id: z.uuid(), parent_id: z.uuid().nullable() }),
        folder_ids: z.array(z.uuid()),
        items: z.array(z.looseObject({ kind: z.string(), target: z.string() })),
      }),
    })
    .parse(await ok(await call(me, "DELETE", `saved/folders/${mid}`)));
  expect(removed.undo.folder).toMatchObject({ id: mid, parent_id: top });
  expect(removed.undo.folder_ids).toEqual([leaf]);
  let state = await readSaved(me);
  expect(state.folders.map(({ name }) => name).sort()).toEqual(["Leaf", "Top"]);
  expect(state.folders.find(({ id }) => id === leaf)?.parent_id).toBe(top);
  expect(state.items[0]?.folder_id).toBe(top);

  const restored = await ok(
    await call(me, "POST", "saved/folders/restore", { undo: removed.undo }),
  );
  expect(restored).toMatchObject({
    restored: true,
    previous_id: mid,
    folder: { name: "Mid", parent_id: top, count: 1 },
  });
  state = await readSaved(me);
  const back = state.folders.find(({ name }) => name === "Mid");
  expect(state.folders.find(({ id }) => id === leaf)?.parent_id).toBe(back?.id);
  expect(state.items[0]?.folder_id).toBe(back?.id);

  // Once something moved, the same undo no longer fits.
  const second = z
    .object({ undo: z.unknown() })
    .parse(
      await ok(await call(me, "DELETE", `saved/folders/${back?.id ?? ""}`)),
    );
  await ok(await call(me, "DELETE", `saved/items${q("metric", metric)}`));
  const conflict = await refused(
    await call(me, "POST", "saved/folders/restore", { undo: second.undo }),
    409,
    "saved.restore_conflict",
  );
  expect(conflict.field).toBe("undo.items");
  expect((await readSaved(me)).folders.map(({ name }) => name).sort()).toEqual([
    "Leaf",
    "Top",
  ]);

  // A sub-folder with the deleted folder's own name moves up: the folder is gone then.
  const x = await folder(me, "Same", top);
  const inner = await folder(me, "Same", x);
  await ok(await call(me, "DELETE", `saved/folders/${x}`));
  state = await readSaved(me);
  expect(state.folders.find(({ id }) => id === x)).toBeUndefined();
  expect(state.folders.find(({ id }) => id === inner)).toMatchObject({
    name: "Same",
    parent_id: top,
  });

  // A real clash with another sibling refuses the delete and changes nothing.
  const y = await folder(me, "Wrapper", top);
  const inside = await folder(me, "Same", y);
  const taken = await refused(
    await call(me, "DELETE", `saved/folders/${y}`),
    409,
    "saved.name_taken",
  );
  // The refusal names the sub-folder to rename.
  expect(taken).toMatchObject({ field: "name", value: "Same" });
  expect(String(taken.suggestion)).toContain(inside);
  expect(
    (await readSaved(me)).folders.find(({ id }) => id === inside)?.parent_id,
  ).toBe(y);
});

it("moves an item among those the person may open, a hidden one keeping its slot, and leaves it out of a folder's undo", async () => {
  const me = await person();
  const box = await folder(me, "Box", null);
  for (const [kind, target] of [
    ["metric", metric],
    ["page", "sales/overview"],
    ["dataset", visible],
  ])
    await ok(
      await call(me, "PUT", "saved/items", { kind, target, folder_id: box }),
    );
  // A hidden item between the first two, as access lost after saving leaves it.
  await migrator.query(
    "update saved_item set position = position * 2 where user_id=$1",
    [me.id],
  );
  await migrator.query(
    "insert into saved_item(user_id,kind,target,folder_id,position) values($1,'metric',$2,$3,1)",
    [me.id, secret, box],
  );
  const stored = async () =>
    (
      await migrator.query<{ target: string; folder_id: string | null }>(
        "select target, folder_id from saved_item where user_id=$1 order by folder_id nulls first, position, created_at",
        [me.id],
      )
    ).rows;
  const shown = async () =>
    (await readSaved(me)).items.map(({ target, position }) => [
      target,
      position,
    ]);
  expect(await shown()).toEqual([
    [metric, 0],
    ["sales/overview", 1],
    [visible, 2],
  ]);
  const moved = await ok(
    await call(me, "PATCH", "saved/items", {
      kind: "dataset",
      target: visible,
      index: 0,
    }),
  );
  expect(moved).toMatchObject({ position: 0 });
  expect(await shown()).toEqual([
    [visible, 0],
    [metric, 1],
    ["sales/overview", 2],
  ]);
  // The hidden item kept the second slot of the folder.
  expect((await stored()).map(({ target }) => target)).toEqual([
    visible,
    secret,
    metric,
    "sales/overview",
  ]);

  // The undo names only what the person may open; the hidden item moves up
  // with the others and stays there on restore.
  const removed = z
    .object({ undo: z.object({ items: z.array(z.unknown()) }).loose() })
    .parse(await ok(await call(me, "DELETE", `saved/folders/${box}`)));
  expect(removed.undo.items).toHaveLength(3);
  expect(JSON.stringify(removed)).not.toContain(secret);
  const restored = await ok(
    await call(me, "POST", "saved/folders/restore", { undo: removed.undo }),
  );
  expect(restored).toMatchObject({ folder: { name: "Box", count: 3 } });
  const after = await stored();
  expect(after.find(({ target }) => target === secret)?.folder_id).toBeNull();
  expect(after.filter(({ folder_id }) => folder_id !== null)).toHaveLength(3);
});

it("keeps one person's folders and items out of reach of another", async () => {
  const owner = await person();
  const other = await person();
  const mine = await folder(owner, "Private", null);
  await ok(
    await call(owner, "PUT", "saved/items", {
      kind: "metric",
      target: metric,
      folder_id: mine,
    }),
  );
  await ok(
    await call(owner, "POST", "pins", { kind: "metric", target: metric }),
  );
  expect(await readSaved(other)).toEqual({
    folders: [],
    items: [],
    pinned_count: 0,
  });
  expect((await readPins(other)).items).toEqual([]);
  const foreign = await call(other, "PATCH", `saved/folders/${mine}`, {
    name: "Mine now",
  });
  const missing = await call(other, "PATCH", `saved/folders/${randomUUID()}`, {
    name: "Mine now",
  });
  expect(foreign.status).toBe(404);
  expect(await foreign.text()).toBe(await missing.text());
  await refused(
    await call(other, "DELETE", `saved/folders/${mine}`),
    404,
    "saved.folder_unavailable",
  );
  await refused(
    await call(other, "POST", "saved/folders", {
      name: "Sub",
      parent_id: mine,
    }),
    404,
    "saved.folder_unavailable",
  );
  await refused(
    await call(other, "PUT", "saved/items", {
      kind: "metric",
      target: metric,
      folder_id: mine,
    }),
    404,
    "saved.folder_unavailable",
  );
  await refused(
    await call(other, "DELETE", `saved/items${q("metric", metric)}`),
    404,
    "saved.target_unavailable",
  );
  await refused(
    await call(other, "DELETE", `pins${q("metric", metric)}`),
    404,
    "saved.target_unavailable",
  );
  expect((await readSaved(owner)).folders.map(({ name }) => name)).toEqual([
    "Private",
  ]);
  expect((await readPins(owner)).items).toHaveLength(1);
});

it("answers the saved state of a target from the caller's own rows only, a hidden target like a missing one", async () => {
  const owner = await person();
  const other = await person();
  const mine = await folder(owner, "Mine", null);
  await ok(
    await call(owner, "PUT", "saved/items", {
      kind: "metric",
      target: metric,
      folder_id: mine,
    }),
  );
  await ok(
    await call(owner, "POST", "pins", { kind: "metric", target: metric }),
  );
  const state = (who: Sign, kind: string, target: string) =>
    call(who, "GET", `saved/state${q(kind, target)}`);
  expect(await ok(await state(owner, "metric", metric))).toEqual({
    pinned: true,
    saved: true,
    folder_id: mine,
  });
  // Another person learns nothing of the owner's pin, item or folder.
  expect(await ok(await state(other, "metric", metric))).toEqual({
    pinned: false,
    saved: false,
    folder_id: null,
  });
  const hiddenState = await state(other, "metric", secret);
  const missingState = await state(other, "metric", `${visible}.missing`);
  expect(hiddenState.status).toBe(200);
  expect(await hiddenState.text()).toBe(await missingState.text());
});

it("refuses writes from another site", async () => {
  const me = await person();
  for (const response of [
    await call(
      me,
      "POST",
      "pins",
      { kind: "metric", target: metric },
      "https://attacker.example",
    ),
    await call(
      me,
      "PUT",
      "pins",
      { order: [], revision: "x" },
      "https://attacker.example",
    ),
    await call(
      me,
      "DELETE",
      `pins${q("metric", metric)}`,
      undefined,
      "https://attacker.example",
    ),
    await call(
      me,
      "POST",
      "saved/folders",
      { name: "X", parent_id: null },
      "https://attacker.example",
    ),
    await call(
      me,
      "PUT",
      "saved/items",
      { kind: "metric", target: metric, folder_id: null },
      "https://attacker.example",
    ),
  ])
    expect(response.status).toBe(403);
  expect((await readPins(me)).items).toEqual([]);
});

it("refuses impersonation, other clients, service accounts and demo visitors", async () => {
  const me = await person();
  const base = me.principal;
  const renderer: Principal = {
    ...base,
    page_export: {
      id: randomUUID(),
      catalog_datasets: [],
      query_datasets: [],
      row_scopes: {},
      alert_sources: {},
      record_sources: {},
      alert_rules: [],
      reference_date: "2026-11-30",
      conditions: [],
      format: "pdf",
      filters: [],
    },
  };
  const impersonated: Principal = {
    ...base,
    impersonation: {
      id: randomUUID(),
      actor_person_id: "actor",
      actor_session_id: "session",
      expires_at: "2099-01-01T00:00:00.000Z",
    },
  };
  const attempts = (principal: Principal) => {
    const id = randomUUID();
    return [
      () => pins.list(principal, id),
      () => pins.add(principal, id, { kind: "metric", target: metric }),
      () => pins.reorder(principal, id, { order: [], revision: "x" }),
      () => pins.remove(principal, id, { kind: "metric", target: metric }),
      () => saved.read(principal, id),
      () => saved.state(principal, id, { kind: "metric", target: metric }),
      () => saved.createFolder(principal, id, { name: "Z", parent_id: null }),
      () =>
        saved.updateFolder(principal, id, { id: randomUUID() }, { name: "Z" }),
      () => saved.removeFolder(principal, id, { id: randomUUID() }),
      () =>
        saved.saveItem(principal, id, {
          kind: "metric",
          target: metric,
          folder_id: null,
        }),
      () => saved.removeItem(principal, id, { kind: "metric", target: metric }),
    ];
  };
  for (const principal of [
    renderer,
    impersonated,
    { ...base, via: "mcp" as const, client_id: "mb-cli" },
    { ...base, via: "api" as const, client_id: "another-app" },
    { ...base, kind: "anonymous" as const, id: "anonymous" },
    { ...base, kind: "service_account" as const },
  ])
    for (const attempt of attempts(principal))
      await expect(attempt()).rejects.toMatchObject({
        status: 403,
        code: "saved.person_required",
      });
  // The same person's own browser, and the CLI's sign-in, may.
  await expect(pins.list(base, randomUUID())).resolves.toMatchObject({
    items: [],
  });
  await expect(
    saved.read({ ...base, via: "cli", client_id: "mb-cli" }, randomUUID()),
  ).resolves.toMatchObject({ folders: [] });
  expect(
    (
      await migrator.query("select 1 from saved_folder where user_id=$1", [
        base.id,
      ])
    ).rowCount,
  ).toBe(0);
});

it("records one allow row per write and none when the audit cannot be written", async () => {
  const me = await person();
  const requestId = randomUUID();
  await pins.add(me.principal, requestId, { kind: "metric", target: metric });
  const folderRow = await saved.createFolder(me.principal, requestId, {
    name: "Audited",
    parent_id: null,
  });
  await saved.saveItem(me.principal, requestId, {
    kind: "metric",
    target: metric,
    folder_id: folderRow.id,
  });
  const rows = await pool.query<{
    resource_kind: string;
    action: string;
    resource_id: string;
  }>(
    "select resource_kind, action, resource_id from audit_event where request_id=$1 and decision='allow' order by id",
    [requestId],
  );
  expect(rows.rows).toEqual([
    { resource_kind: "pin", action: "add", resource_id: `metric:${metric}` },
    {
      resource_kind: "saved",
      action: "create_folder",
      resource_id: folderRow.id,
    },
    {
      resource_kind: "saved",
      action: "save_item",
      resource_id: `metric:${metric}`,
    },
  ]);

  const failing = {
    ...audit,
    record: () => Promise.reject(new Error("audit down")),
  };
  const brokenPins = createPins({ pool, audit: failing, resolve });
  const brokenSaved = createSaved({ pool, audit: failing, resolve });
  await expect(
    brokenPins.add(me.principal, randomUUID(), {
      kind: "dataset",
      target: visible,
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
  await expect(
    brokenPins.remove(me.principal, randomUUID(), {
      kind: "metric",
      target: metric,
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
  await expect(
    brokenSaved.createFolder(me.principal, randomUUID(), {
      name: "Lost",
      parent_id: null,
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
  await expect(
    brokenSaved.removeFolder(me.principal, randomUUID(), { id: folderRow.id }),
  ).rejects.toMatchObject({ code: "unavailable" });
  await expect(
    brokenSaved.removeItem(me.principal, randomUUID(), {
      kind: "metric",
      target: metric,
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect((await readPins(me)).items.map(({ target }) => target)).toEqual([
    metric,
  ]);
  const after = await readSaved(me);
  expect(after.folders.map(({ name }) => name)).toEqual(["Audited"]);
  expect(after.items).toHaveLength(1);
});
