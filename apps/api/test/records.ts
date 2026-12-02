import { randomUUID } from "node:crypto";
import type pg from "pg";
import type {
  CatalogAction,
  CatalogRecordType,
} from "../src/access/page-catalog.js";

/**
 * The record types every records test deploys, so tests sharing a database
 * declare the same set: a type on an entity that only its author edits, one
 * that never changes, and an annotation on a metric over a range.
 */
export const RECORD_TYPES: CatalogRecordType[] = [
  {
    name: "partner_note",
    entity: "partners.partner",
    key: "partners.partner_id",
    fields: [
      { name: "text", type: "text", required: true, max: 20 },
      { name: "kind", type: "choice", options: ["call", "visit", "contract"] },
      { name: "score", type: "number", scale: 2, min: 0, max: 10 },
      { name: "due", type: "date" },
      { name: "done", type: "bool" },
      { name: "owner", type: "person" },
    ],
    edit: "own",
    roles: ["account_manager"],
    publish: true,
  },
  {
    name: "partner_receipt",
    entity: "partners.partner",
    key: "partners.partner_id",
    fields: [{ name: "text", type: "text", max: 200 }],
    edit: "none",
  },
  {
    name: "annotation",
    attach: {
      metrics: [{ metric: "net_sales", dataset: "orders" }],
      date: "range",
      narrow_by: ["orders.country"],
    },
    fields: [{ name: "text", type: "text", max: 280 }],
    edit: "role",
  },
];

/**
 * The actions that write those types: account managers write notes, receipts
 * and annotations. A role no action names writes no record.
 */
export const RECORD_ACTIONS: CatalogAction[] = (
  [
    ["add_partner_note", "partner_note"],
    ["sign_partner_receipt", "partner_receipt"],
    ["annotate_sales", "annotation"],
  ] as const
).map(([name, records]) => ({
  name,
  label: name,
  entity: "partners.partner",
  fields: [],
  target: { records },
  roles: ["account_manager"],
}));

/**
 * A budget type as the template declares it, on these metrics: one record per
 * metric and month, quarter or year, set by the team its budget: tag names.
 */
export const budgetType = (
  metrics: { metric: string; dataset: string }[],
): CatalogRecordType => ({
  name: "budget",
  attach: { metrics, date: "period", grains: ["month", "quarter", "year"] },
  fields: [
    { name: "value", type: "number", required: true, scale: 2 },
    { name: "comment", type: "text", max: 280 },
  ],
  edit: "owner",
  owners_from: ["budget"],
  publish: true,
});

/** The first day of the month `offset` months from the current UTC month. */
export function monthStart(offset: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
    .toISOString()
    .slice(0, 10);
}

/** The last day of the month `offset` months from the current UTC month. */
export function monthEnd(offset: number): string {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + 1, 0),
  )
    .toISOString()
    .slice(0, 10);
}

/** A person with a live session: the credential record_apply requires. */
export type RecordWriter = { id: string; session: string };

/** Adds a person who can sign in, and a session of theirs that lasts an hour. */
export async function addRecordWriter(
  migrator: pg.Pool,
): Promise<RecordWriter> {
  const id = `records_${randomUUID().replaceAll("-", "")}`;
  await migrator.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
      values ($1,'Records test',$2,'oidc',true,now())`,
    [id, `${id}@example.com`],
  );
  await migrator.query(
    "insert into session(id,user_id,token,expires_at,updated_at) values ($1,$2,$1,now()+interval '1 hour',now())",
    [`session_${id}`, id],
  );
  return { id, session: `session_${id}` };
}

/** Report a protected dataset as if this digest had just been published. */
export async function publishRecordRowPolicy(
  migrator: pg.Pool,
  dataset: string,
  digest: string,
): Promise<() => Promise<void>> {
  const id = `dataset:${dataset}`;
  const {
    rows: [previous],
  } = await migrator.query<{ attrs: unknown }>(
    "select attrs from catalog_node where id=$1",
    [id],
  );
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,attrs)
     values ($1,'dataset','semantic',$2,jsonb_build_object('row_scoped',true,'semantic_source_digest',$3::text))
     on conflict (id) do update set attrs=catalog_node.attrs||excluded.attrs`,
    [id, dataset, digest],
  );
  return async () => {
    if (previous === undefined)
      await migrator.query("delete from catalog_node where id=$1", [id]);
    else
      await migrator.query("update catalog_node set attrs=$2 where id=$1", [
        id,
        JSON.stringify(previous.attrs),
      ]);
  };
}
