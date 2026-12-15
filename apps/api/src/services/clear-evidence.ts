import type { Authorizer } from "../access/authorize.js";
import { decideTags } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { Queryable } from "./freshness.js";

const CLEAR_TAGS = `select distinct event.request_id, tag from audit_event event
  cross join lateral jsonb_array_elements_text(
    case when jsonb_typeof(event.after->'unmasked')='array' then event.after->'unmasked' else '[]'::jsonb end
  ) tag
  where event.request_id=any($1::uuid[]) and event.action='query'`;

/**
 * The query requests whose compiled SQL or plan this reader may not be shown:
 * the caller saw a policy tag in the clear that this reader sees masked, so
 * the SQL's filter literals can hold values of that tag's columns. A table's
 * Total of its shown rows writes every shown key into its SQL that way. The
 * tags come from the query's own audit rows; Cerbos failing throws.
 */
export async function clearerThan(
  db: Queryable,
  authorizer: Authorizer,
  principal: Principal,
  requestIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (requestIds.length === 0) return new Set();
  const { rows } = await db.query<{ request_id: string; tag: string }>(
    CLEAR_TAGS,
    [requestIds],
  );
  const { masked } = await decideTags(
    authorizer,
    principal,
    rows.map(({ tag }) => tag),
  );
  return new Set(
    rows.flatMap(({ request_id, tag }) =>
      masked.has(tag) ? [request_id] : [],
    ),
  );
}
