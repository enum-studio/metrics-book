import type { QueryResult, QueryResultRow } from "pg";
import { nameFor, type Principal } from "../access/principal.js";
import { verifiedAnswer, type VerifiedAnswer } from "./question-shapes.js";

/**
 * Whoever may see a resource may see its questions; a question on anything
 * else does not exist for them. One SQL predicate over question `q` decides it
 * from what the caller may see: datasets ($datasets), report paths
 * ($reports, without the `report:` prefix) and page paths ($pages). A metric
 * is visible when its dataset is and it is not hidden, the catalog's rule.
 */
export function visibleQuestion(
  datasets: number,
  reports: number,
  pages: number,
) {
  return `((q.resource_kind='dataset' and q.resource_key=any($${String(datasets)}::text[])
    and exists(select from catalog_node n where n.id='dataset:' || q.resource_key and n.kind='dataset'))
  or (q.resource_kind='metric' and exists(select from catalog_node n
    where n.id='metric:' || q.resource_key and n.kind='metric'
      and n.dataset=any($${String(datasets)}::text[]) and not (n.attrs @> '{"hidden":true}'::jsonb)))
  or (q.resource_kind='report' and q.resource_key=any($${String(reports)}::text[]))
  or (q.resource_kind='page' and q.resource_key=any($${String(pages)}::text[])))`;
}

/** What the caller may see, as visibleQuestion reads it. */
export type Seen = { datasets: string[]; reports: string[]; pages: string[] };

/** A pool or one connection: anything that runs a text query with values. */
type Queryable = {
  query<R extends QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>>;
};
type Row = {
  question_id: string;
  resource_kind: VerifiedAnswer["resource_kind"];
  resource_key: string;
  question: string;
  answer: string;
  answered_by: string | null;
  verified_by: string | null;
  verified_at: Date;
  edited_at: Date | null;
};
const SELECT = `select q.id as question_id,q.resource_kind,q.resource_key,q.title as question,a.body as answer,
  (select u.name from "user" u where u.id=a.author) as answered_by,
  (select u.name from "user" u where u.id=a.verified_by) as verified_by,
  a.verified_at,a.edited_at
  from question q join answer a on a.question_id=q.id and a.verified_at is not null`;
const present = (principal: Principal) => (row: Row) =>
  verifiedAnswer.parse({
    ...row,
    answered_by: nameFor(principal, row.answered_by),
    verified_by: nameFor(principal, row.verified_by),
    source: "people",
    verified_at: row.verified_at.toISOString(),
    edited_at: row.edited_at === null ? null : row.edited_at.toISOString(),
  });

/**
 * Verified answers whose question or answer shares a word with the search,
 * on resources the caller may see, best match first. Search hands in what it
 * already decided the caller may see; page questions are left out of search,
 * which decides no pages.
 */
export async function verifiedAnswersMatching(
  db: Queryable,
  principal: Principal,
  query: string,
  seen: Omit<Seen, "pages">,
  limit = 3,
): Promise<VerifiedAnswer[]> {
  const { rows } = await db.query<Row>(
    `with words as (
       select nullif(replace(plainto_tsquery('simple',$1)::text,' & ',' | '),'')::tsquery as w
     )
     ${SELECT}, words
     where words.w is not null and ${visibleQuestion(2, 3, 4)}
       and to_tsvector('simple',q.title || ' ' || coalesce(q.body,'') || ' ' || a.body) @@ words.w
     order by ts_rank_cd(to_tsvector('simple',q.title || ' ' || coalesce(q.body,'') || ' ' || a.body),words.w) desc,a.verified_at desc,q.id
     limit $5`,
    [query, seen.datasets, seen.reports, [], limit],
  );
  return rows.map(present(principal));
}

/**
 * The verified answers on one resource the caller has already been allowed
 * to read, newest first.
 */
export async function verifiedAnswersOn(
  db: Queryable,
  principal: Principal,
  kind: VerifiedAnswer["resource_kind"],
  key: string,
  limit = 5,
): Promise<VerifiedAnswer[]> {
  const { rows } = await db.query<Row>(
    `${SELECT} where q.resource_kind=$1 and q.resource_key=$2 order by a.verified_at desc,q.id limit $3`,
    [kind, key, limit],
  );
  return rows.map(present(principal));
}
