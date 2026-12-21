import { DEFAULT_UI } from "../services/ui.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { z } from "zod";
import { afterAll, beforeEach, expect, it } from "vitest";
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
import type { CatalogPage } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createTargetResolver } from "../services/pins.js";
import { createSaved } from "../services/saved.js";
import { visibleSections } from "../services/pages.js";

// A person's space (docs/specs/2026-12-10-your-space.md): blocks of pages
// filed in their saved folders. A block is found again by what it reads when
// its page is edited; a block whose page or dataset the person may no longer
// see, or that was deleted, is left out of every answer alike, so the answer
// never tells the two apart; nobody else can list,
// move, rename or remove it; and every read and change is audited.

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const tag = randomUUID().slice(0, 8);
const open = `sp_open_${tag}`;
const secret = `sp_secret_${tag}`;
const tiles = (dataset: string, metric: string, title?: string) => ({
  kpi_tiles: {
    metrics: [{ dataset, metric }],
    ...(title === undefined ? {} : { title }),
  },
});
type Sections = CatalogPage["sections"];
const definitions = new Map<string, { kind: string; sections: Sections }>();
/** The pages each test's reader may open; the others answer like missing ones. */
let openPages = new Set<string>();
/** The datasets the reader may see. */
let datasets = new Set<string>();
const reset = () => {
  definitions.clear();
  definitions.set("sales/overview", {
    kind: "dashboard",
    sections: [
      {
        blocks: [
          tiles(open, "revenue", "Revenue"),
          tiles(secret, "margin", "Margin"),
          { alerts: { metrics: [{ dataset: open, metric: "revenue" }] } },
        ],
      },
    ],
  });
  definitions.set("finance/costs", {
    kind: "dashboard",
    sections: [{ blocks: [tiles(open, "costs")] }],
  });
  definitions.set("guides/start", {
    kind: "guide",
    sections: [{ blocks: [tiles(open, "revenue")] }],
  });
  openPages = new Set(["sales/overview", "guides/start"]);
  datasets = new Set([open]);
};
reset();
beforeEach(reset);
const authorizer: Authorizer = {
  hasAdminPermission: () => Promise.resolve(false),
  authorize: (_principal, _action, resources) =>
    Promise.resolve(resources.map(({ id }) => id !== `dataset:${secret}`)),
};
// Whether each read of the pages asked for an exact answer (pages.ts).
const blockReads: { exact: boolean; labels: "authored" | "display" }[] = [];
const linkPages = (
  _who?: unknown,
  _request?: string,
  exact = false,
  labels: "authored" | "display" = "display",
) => {
  blockReads.push({ exact, labels });
  return Promise.resolve(
    [...definitions]
      .filter(([path]) => openPages.has(path))
      .map(([path, page]) => ({
        path,
        title: path,
        // As the page service answers it: blocks over hidden datasets left out.
        sections: visibleSections(page.sections, datasets, datasets),
      })),
  );
};
const resolve = createTargetResolver({
  ui: DEFAULT_UI,
  pool,
  authorizer,
  catalog: {
    names: () => [open, secret],
    attributes: () => Promise.resolve(datasetAttributes([])),
  },
  reports: new Map(),
  linkPages,
});
const saved = createSaved({
  pool,
  audit,
  resolve,
  pages: { linkPages, definition: (path) => definitions.get(path) },
});
const built = build([]);
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "space",
  saved,
  apiKeys: apiKeyRuntime(pool),
});
afterAll(async () => {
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
const call = (who: Sign, method: string, path: string, body?: unknown) =>
  from(app, `/api/v1/me/${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      origin: BASE,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function ok(response: Response) {
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body as Record<string, unknown>;
}
async function refused(response: Response, status: number, code: string) {
  const body = z
    .object({ error: z.string() })
    .loose()
    .parse(await response.json());
  expect(response.status, JSON.stringify(body)).toBe(status);
  expect(body.error).toBe(code);
  return body;
}
const item = z.object({
  kind: z.string(),
  target: z.string(),
  folder_id: z.string().nullable(),
  position: z.number(),
  name: z.string().nullable(),
  label: z.string(),
  href: z.string().nullable(),
  state: z.string(),
  block: z
    .object({
      page: z.string(),
      place: z.string(),
      kind: z.string(),
      filters: z.record(z.string(), z.unknown()).nullable(),
    })
    .nullable(),
});
const readSpace = async (who: Sign) =>
  z
    .object({
      folders: z.array(z.object({ id: z.string(), count: z.number() })),
      items: z.array(item),
    })
    .parse(await ok(await call(who, "GET", "saved")));
async function section(who: Sign, name: string) {
  return z
    .object({ id: z.string() })
    .parse(
      await ok(
        await call(who, "POST", "saved/folders", { name, parent_id: null }),
      ),
    ).id;
}
async function addBlock(
  who: Sign,
  body: Partial<{
    page: string;
    place: string;
    filters: Record<string, string | string[]> | null;
    folder_id: string | null;
    name: string | null;
  }>,
) {
  return call(who, "POST", "saved/blocks", {
    page: "sales/overview",
    place: "0.0",
    filters: null,
    folder_id: null,
    ...body,
  });
}

it("adds a block with its filters, lists it at its place and finds it again after the page is edited", async () => {
  const me = await person();
  const monday = await section(me, "Monday morning");
  const added = z.object({ target: z.uuid(), kind: z.literal("block") }).parse(
    await ok(
      await addBlock(me, {
        folder_id: monday,
        filters: { period: "last_30_days", country: ["DK"] },
      }),
    ),
  );
  // Its place is only right when every block before it could be decided.
  expect(blockReads.at(-1)).toEqual({ exact: true, labels: "authored" });
  let space = await readSpace(me);
  expect(blockReads.at(-1)).toEqual({ exact: false, labels: "authored" });
  expect(space.items).toEqual([
    expect.objectContaining({
      kind: "block",
      target: added.target,
      folder_id: monday,
      position: 0,
      label: "Revenue",
      state: "ok",
      href: "/pages/sales/overview?period=last_30_days&country=DK",
      block: {
        page: "sales/overview",
        place: "0.0",
        kind: "kpi_tiles",
        filters: { period: "last_30_days", country: ["DK"] },
      },
    }),
  ]);
  expect(space.folders.find((one) => one.id === monday)?.count).toBe(1);

  // A section added above it and its tile renamed: it is the same block.
  const page = definitions.get("sales/overview");
  if (!page) throw new Error("Missing page");
  definitions.set("sales/overview", {
    ...page,
    sections: [
      { blocks: [tiles(open, "orders")] },
      {
        blocks: [
          tiles(open, "orders"),
          tiles(open, "revenue", "Revenue this week"),
        ],
      },
    ],
  });
  space = await readSpace(me);
  expect(space.items[0]).toMatchObject({
    label: "Revenue this week",
    state: "ok",
    block: { place: "1.1" },
  });

  // Gone from the page: left out and not counted, its section kept. The row
  // stays, since the page is still there.
  definitions.set("sales/overview", {
    ...page,
    sections: [{ blocks: [tiles(open, "orders")] }],
  });
  space = await readSpace(me);
  expect(space.items).toEqual([]);
  expect(space.folders.find((one) => one.id === monday)?.count).toBe(0);
  const stored = await migrator.query(
    "select 1 from saved_item where user_id=$1 and target=$2",
    [me.id, added.target],
  );
  expect(stored.rowCount).toBe(1);
  const audited = await migrator.query<{ action: string; decision: string }>(
    "select action, decision from audit_event where principal_id=$1 and action='save_block'",
    [me.id],
  );
  expect(audited.rows).toEqual([{ action: "save_block", decision: "allow" }]);
});

it("leaves out a block whose page or dataset the person may no longer see like a deleted one", async () => {
  const me = await person();
  const shelf = await section(me, "Shelf");
  openPages = new Set(["sales/overview", "finance/costs"]);
  await ok(await addBlock(me, { folder_id: shelf }));
  await ok(await addBlock(me, { page: "finance/costs", place: "0.0" }));
  const raw = async () => {
    const response = await call(me, "GET", "saved");
    expect(response.status).toBe(200);
    return response.text();
  };

  // finance/costs closed: its block is left out, and not counted.
  openPages = new Set(["sales/overview"]);
  const pageHidden = await raw();
  const space = await readSpace(me);
  expect(space.items.map((one) => [one.state, one.label])).toEqual([
    ["ok", "Revenue"],
  ]);
  expect(space.folders.find((one) => one.id === shelf)?.count).toBe(1);
  // Deleted from the project: byte for byte the same answer, so whether
  // finance/costs still exists cannot be watched from outside it.
  definitions.delete("finance/costs");
  expect(await raw()).toBe(pageHidden);
  for (const word of ["finance/costs", "costs"])
    expect(pageHidden).not.toContain(word);

  // A tile over a hidden dataset answers like a tile deleted from its page.
  datasets = new Set();
  const datasetHidden = await raw();
  expect(datasetHidden).not.toContain("Revenue");
  expect(datasetHidden).not.toContain(open);
  datasets = new Set([open]);
  const page = definitions.get("sales/overview");
  if (!page) throw new Error("Missing page");
  definitions.set("sales/overview", {
    ...page,
    sections: [{ blocks: [tiles(open, "orders")] }],
  });
  expect(await raw()).toBe(datasetHidden);
});

it("refuses a block on a hidden page, at a hidden or missing place, and a member or guide block", async () => {
  const me = await person();
  openPages = new Set(["sales/overview", "guides/start"]);
  await refused(
    await addBlock(me, { page: "finance/costs" }),
    404,
    "saved.target_unavailable",
  );
  await refused(
    await addBlock(me, { page: "nowhere/at-all" }),
    404,
    "saved.target_unavailable",
  );
  // The margin tile reads a dataset the person may not see: it is not on
  // the page as they see it, so place 0.1 is the alerts block, a member block.
  await refused(await addBlock(me, { place: "0.1" }), 400, "invalid_body");
  await refused(
    await addBlock(me, { place: "0.2" }),
    404,
    "saved.target_unavailable",
  );
  await refused(
    await addBlock(me, { page: "guides/start" }),
    400,
    "invalid_body",
  );
  await refused(
    await addBlock(me, { place: "0.0; drop" }),
    400,
    "invalid_input",
  );
  await refused(
    await addBlock(me, {
      filters: Object.fromEntries(
        Array.from({ length: 40 }, (_, at) => [`f${String(at)}`, "x"]),
      ),
    }),
    400,
    "invalid_input",
  );
  expect((await readSpace(me)).items).toEqual([]);
  const denied = await migrator.query(
    "select 1 from audit_event where principal_id=$1 and action='save_block' and decision='deny'",
    [me.id],
  );
  expect(denied.rowCount).toBeGreaterThanOrEqual(4);
});

it("orders, moves and renames items, and no one else can list, move, rename or remove them", async () => {
  const me = await person();
  const other = await person();
  const first = await section(me, "First");
  const second = await section(me, "Second");
  const a = z
    .object({ target: z.string() })
    .parse(await ok(await addBlock(me, { folder_id: first }))).target;
  await ok(
    await call(me, "PUT", "saved/items", {
      kind: "page",
      target: "sales/overview",
      folder_id: first,
    }),
  );
  let space = await readSpace(me);
  expect(space.items.map((one) => [one.kind, one.position])).toEqual([
    ["block", 0],
    ["page", 1],
  ]);
  // The page to the top, then the block renamed and moved to Second.
  expect(
    await ok(
      await call(me, "PATCH", "saved/items", {
        kind: "page",
        target: "sales/overview",
        index: 0,
      }),
    ),
  ).toMatchObject({ changed: true, position: 0 });
  await ok(
    await call(me, "PATCH", "saved/items", {
      kind: "block",
      target: a,
      folder_id: second,
      name: "Weekly revenue",
    }),
  );
  // A write decides on every figure: a read that cannot have them all
  // answers 503 rather than taking the blocks for gone.
  expect(blockReads.at(-1)).toEqual({ exact: true, labels: "authored" });
  space = await readSpace(me);
  expect(
    space.items.map((one) => [
      one.kind,
      one.folder_id,
      one.position,
      one.label,
    ]),
  ).toEqual([
    ["block", second, 0, "Weekly revenue"],
    ["page", first, 0, "sales/overview"],
  ]);
  // A name back to null gives back the block's own label.
  await ok(
    await call(me, "PATCH", "saved/items", {
      kind: "block",
      target: a,
      name: null,
    }),
  );
  expect((await readSpace(me)).items[0]?.label).toBe("Revenue");
  // Sections reorder by index.
  await ok(await call(me, "PATCH", `saved/folders/${second}`, { index: 0 }));
  const folders = z
    .object({
      folders: z.array(z.object({ id: z.string(), position: z.number() })),
    })
    .parse(await ok(await call(me, "GET", "saved")));
  expect(
    folders.folders
      .toSorted((x, y) => x.position - y.position)
      .map((one) => one.id),
  ).toEqual([second, first]);

  // Someone else: nothing listed, and every change answers like a missing item.
  expect((await readSpace(other)).items).toEqual([]);
  await refused(
    await call(other, "PATCH", "saved/items", {
      kind: "block",
      target: a,
      name: "Mine now",
    }),
    404,
    "saved.target_unavailable",
  );
  await refused(
    await call(
      other,
      "DELETE",
      `saved/items?kind=block&target=${encodeURIComponent(a)}`,
    ),
    404,
    "saved.target_unavailable",
  );
  await refused(
    await call(other, "PUT", "saved/items", {
      kind: "block",
      target: a,
      folder_id: null,
    }),
    404,
    "saved.target_unavailable",
  );
  // Nor can a block move into another person's folder.
  await refused(
    await call(me, "PATCH", "saved/items", {
      kind: "block",
      target: a,
      folder_id: await section(other, "Theirs"),
    }),
    404,
    "saved.folder_unavailable",
  );
  // Deleting and restoring a section with the block read exactly too.
  const removed = z
    .object({ undo: z.unknown() })
    .parse(await ok(await call(me, "DELETE", `saved/folders/${second}`)));
  expect(blockReads.at(-1)).toEqual({ exact: true, labels: "authored" });
  await ok(
    await call(me, "POST", "saved/folders/restore", { undo: removed.undo }),
  );
  expect(blockReads.at(-1)).toEqual({ exact: true, labels: "authored" });
  await ok(
    await call(
      me,
      "DELETE",
      `saved/items?kind=block&target=${encodeURIComponent(a)}`,
    ),
  );
  expect(blockReads.at(-1)).toEqual({ exact: true, labels: "authored" });
  expect((await readSpace(me)).items.map((one) => one.kind)).toEqual(["page"]);
});

it("refuses impersonation, other clients, service accounts and demo visitors", async () => {
  const me = await person();
  const base = me.principal;
  const impersonated: Principal = {
    ...base,
    impersonation: {
      id: randomUUID(),
      actor_person_id: "actor",
      actor_session_id: "session",
      expires_at: "2099-01-01T00:00:00.000Z",
    },
  };
  for (const principal of [
    impersonated,
    { ...base, via: "mcp" as const, client_id: "mb-cli" },
    { ...base, via: "api" as const, client_id: "another-app" },
    { ...base, kind: "anonymous" as const, id: "anonymous" },
    { ...base, kind: "service_account" as const },
  ]) {
    await expect(
      saved.addBlock(principal, randomUUID(), {
        page: "sales/overview",
        place: "0.0",
        filters: null,
        folder_id: null,
      }),
    ).rejects.toMatchObject({ status: 403, code: "saved.person_required" });
    await expect(
      saved.updateItem(principal, randomUUID(), {
        kind: "block",
        target: randomUUID(),
        index: 0,
      }),
    ).rejects.toMatchObject({ status: 403, code: "saved.person_required" });
  }
  expect(
    (await pool.query("select 1 from saved_item where user_id=$1", [base.id]))
      .rowCount,
  ).toBe(0);
});
