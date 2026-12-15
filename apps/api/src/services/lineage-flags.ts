import type pg from "pg";

import { lineageFlags, type LineageFlag } from "./lineage-untagged.js";
import { ServiceError } from "./service-error.js";

/**
 * The policy tag lineage flags of the generation an answer serves
 * (docs/specs/2026-11-28-column-policy-tags-and-masking.md, decision 1). The
 * runner's policy_tag_lineage step writes them between transform and publish,
 * keyed to the run, so they exist before any generation is served. Every data
 * exit reads the flags of the run it serves from that table, never the
 * catalog's copy, which the catalog sync writes after publish.
 *
 * A run with no record, in a project that declares a policy tag, is refused:
 * its columns may carry a tag the check would have flagged.
 */

type Queryable = {
  query<R extends pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>>;
};

/**
 * The run whose marts are served, as freshness.ts servedRun reads it: the
 * newest passed publish, or the run the newest passed rollback went back to.
 */
export const SERVED_RUN = `select case when kind = 'publish' then coalesce(s.detail->>'run_id', s.run_id::text) else s.detail->>'run_id' end as run_id,
            s.started_at as at
       from run_step s join run r on r.id = s.run_id
      where r.trigger <> 'bench' and s.status = 'passed' and s.kind in ('publish', 'rollback')
      order by s.started_at desc, s.id desc
      limit 1`;

/**
 * The runs in force, read in one statement so they share one snapshot: the
 * served run (SERVED_RUN) and each publish_intent requested after the
 * newest passed publish or rollback step started. The runner writes an
 * intent before the warehouse switches and records the switch with the same
 * time, so a switch whose record failed stays pending until a later publish
 * or rollback resolves it. An intent is compared with that one newest step
 * time, never with every step, so the read stays one index probe per side
 * however many intents and steps accumulate (migration 0099).
 */
export const RUNS_IN_FORCE = `with served as (${SERVED_RUN})
select 'served' as role, run_id, at::text as at from served
union all
select 'pending' as role, i.run_id::text as run_id, i.requested_at::text as at
  from publish_intent i join run r on r.id = i.run_id
 where r.trigger <> 'bench'
   and i.requested_at > coalesce((select at from served), '-infinity'::timestamptz)
order by role desc, at, run_id`;

/**
 * The runs in force and a stamp of the state they were read from. Two reads
 * with one stamp saw the same served step and the same pending intents, so
 * no switch began between them: every switch first commits an intent, which
 * is pending or is resolved by a newer passed step.
 */
export type RunsInForce = { runs: (string | null)[]; stamp: string };

/**
 * Whether the catalog was synced after the one run in force was served, so its
 * `reads` edges are no older than that run. False while a switch is pending, and
 * before the first publish. A deploy may still change a definition until its own
 * catalog job has run: dimensionTags decides only stored narrow values and the
 * filters of figures, and a query is checked on its own plan.
 */
export async function catalogFollowsServedRun(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ follows: boolean | null }>(
    `with in_force as (${RUNS_IN_FORCE})
     select bool_and(role = 'served' and exists (
              select from catalog_sync c
               where c.status = 'passed' and c.started_at >= in_force.at::timestamptz
            )) as follows
       from in_force`,
  );
  return rows[0]?.follows === true;
}

export async function readRunsInForce(db: Queryable): Promise<RunsInForce> {
  const { rows } = await db.query<{
    role: string;
    run_id: string | null;
    at: string | null;
  }>(RUNS_IN_FORCE);
  const runs: (string | null)[] = [];
  for (const row of rows)
    if (row.role === "served" || !runs.includes(row.run_id))
      runs.push(row.run_id);
  const stamp = rows
    .map((row) => `${row.role}:${row.run_id ?? ""}@${row.at ?? ""}`)
    .join(",");
  return { runs, stamp };
}

/**
 * The runs whose tags and flags are in force: the served run, and every run
 * a publish or rollback is switching to (RUNS_IN_FORCE). While a switch is
 * pending anfra may serve either, so every data exit masks and denies by the
 * union of their records. Empty before the first publish.
 */
export async function runsInForce(db: Queryable): Promise<(string | null)[]> {
  return (await readRunsInForce(db)).runs;
}

/**
 * The refusal of an answer whose runs in force changed while anfra ran it: a
 * publish or rollback began after its masking was read, so anfra may have
 * read a generation that masking does not cover. Nothing is served; a retry
 * reads the new runs in force.
 */
export function runsInForceChanged(before: RunsInForce): ServiceError {
  const runs = before.runs.map((run) => run ?? "no run").join("+");
  return new ServiceError(
    503,
    "unavailable",
    "A publish or rollback began while this request ran, so its answer may come from a generation its masking was not read for. Nothing was served. Retry the request.",
    5,
    {
      field: "run_id",
      value: runs || "no run",
      rule: "catalog_unavailable: every data exit reads the runs in force again after anfra answers and before any row leaves; an answer whose runs in force changed meanwhile is refused.",
      suggestion:
        "Retry the request: it reads the masking of the generation now in force.",
    },
  );
}

/**
 * Refuses, with runsInForceChanged, unless the runs in force are still the
 * ones `before` read.
 */
export async function confirmRunsInForce(
  db: Queryable,
  before: RunsInForce,
): Promise<void> {
  const now = await readRunsInForce(db);
  if (now.stamp !== before.stamp) throw runsInForceChanged(before);
}

/**
 * The runs in force for one read of several queries, such as a page read,
 * so it reads them a few times rather than twice per query.
 *
 * `before` is the newest read that has settled, or the read's first: a
 * query's masking reads the lineage of exactly those runs. `confirm` still
 * refuses each answer whose runs changed, on a read that began after the
 * query asked: one already running when it asks never counts, and every
 * query that asks while one runs shares the next, which starts once it
 * settles. A failed read is not shared. A query that starts after a switch
 * but before any confirming read has seen it reads a stale `before`, and
 * its confirm refuses it, retryably: a few more refusals around a publish,
 * never an answer served under the wrong runs.
 */
export function readRunsInForceOnce(db: Queryable) {
  let latest: Promise<RunsInForce> | undefined;
  // The confirming read now running, and the one queued behind it.
  let running: Promise<unknown> = Promise.resolve();
  let next: Promise<RunsInForce> | undefined;
  const keep = (reading: Promise<RunsInForce>) => {
    reading.then(
      () => {
        latest = reading;
      },
      () => {
        if (latest === reading) latest = undefined;
      },
    );
  };
  const fresh = (): Promise<RunsInForce> => {
    if (next !== undefined) return next;
    const mine = running
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        // Whoever asks from here on asked after this read began.
        next = undefined;
        return readRunsInForce(db);
      });
    next = mine;
    running = mine;
    keep(mine);
    return mine;
  };
  return {
    before(): Promise<RunsInForce> {
      if (latest === undefined) {
        const reading = readRunsInForce(db);
        latest = reading;
        keep(reading);
      }
      return latest;
    },
    async confirm(before: RunsInForce): Promise<void> {
      const now = await fresh();
      if (now.stamp !== before.stamp) throw runsInForceChanged(before);
    },
  };
}

/** One flagged column of a run: its catalog node id and its flags. */
export type RunFlag = {
  /** `dbt_column:<model>.<column>` or `raw_column:<table>.<column>`. */
  nodeId: string;
  /** `<model>.<column>`, as lineage-untagged.ts names a flagged column. */
  column: string;
  flags: LineageFlag[];
};

/**
 * The refusal of an answer when a run in force (the served run, or one a
 * publish or rollback is switching to) has no lineage record. It names that
 * run in `field` and `value`.
 */
export function lineageUnrecorded(run: string | null): ServiceError {
  return new ServiceError(
    503,
    "unavailable",
    `Run ${run ?? "(unnamed)"} is in force but has no policy tag lineage record, so the api cannot tell which columns its lineage check flags. Retry after the next passed run.`,
    5,
    {
      field: "run_id",
      value: run ?? "no run",
      rule: "catalog_unavailable: every data exit reads the lineage flags and declared tags of each run in force (the served run and any run a publish or rollback is switching to); a run the policy_tag_lineage step did not record is refused in a project that declares a policy tag.",
      suggestion:
        "Run the chain (mb run chain) so the policy_tag_lineage step records the next generation before it is published, then retry.",
    },
  );
}

const nodeColumn = (nodeId: string) =>
  nodeId.slice(nodeId.indexOf(":") + 1).toLowerCase();

/**
 * Whether the project declares a policy tag: a tag node in the catalog, or a
 * lineage record that says a column declares one.
 */
async function declaresTags(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ declares: boolean }>(
    "select exists(select from catalog_node where kind = 'policy_tag') or exists(select from policy_tag_lineage where declares_tags) as declares",
  );
  return rows[0]?.declares === true;
}

/**
 * The flags of one run, or null when its lineage step left no record. A run
 * id that is null (a rollback that did not name its run) has no record.
 */
export async function runLineageFlags(
  db: Queryable,
  run: string | null,
): Promise<RunFlag[] | null> {
  if (run === null) return null;
  const { rows } = await db.query<{
    recorded: boolean;
    node_id: string | null;
    tags: unknown;
    detail: unknown;
  }>(
    "select true as recorded, f.node_id, f.tags, f.detail from policy_tag_lineage l left join policy_tag_lineage_flag f on f.run_id = l.run_id where l.run_id = $1::uuid order by f.node_id",
    [run],
  );
  if (rows.length === 0) return null;
  return rows.flatMap((row) => {
    if (row.node_id === null) return [];
    const column = nodeColumn(row.node_id);
    // Any shape the database accepted is still a flag (lineage-untagged.ts).
    const flags = lineageFlags(column, row.tags ?? ["unknown"], row.detail);
    return [{ nodeId: row.node_id, column, flags }];
  });
}

/**
 * The flags of the run `run` names, refusing a run with no record in a
 * project that declares a policy tag. Empty when nothing is flagged.
 */
export async function requiredLineageFlags(
  db: Queryable,
  run: string | null,
): Promise<RunFlag[]> {
  const flags = await recordedLineageFlags(db, run);
  if (flags === null) throw lineageUnrecorded(run);
  return flags;
}

/**
 * The flags of the run `run` names, or null when it has no record in a
 * project that declares a policy tag, which the caller refuses.
 */
export async function recordedLineageFlags(
  db: Queryable,
  run: string | null,
): Promise<RunFlag[] | null> {
  const flags = await runLineageFlags(db, run);
  if (flags !== null) return flags;
  return (await declaresTags(db)) ? null : [];
}

/**
 * The flags of the generation the api serves now, and of any generation a
 * pending switch may already serve (runsInForce). Before the first publish
 * nothing is served, so nothing is flagged. A run in force with no record,
 * in a project that declares a policy tag, is refused.
 */
export async function servedLineageFlags(db: Queryable): Promise<RunFlag[]> {
  const flags: RunFlag[] = [];
  for (const run of await runsInForce(db))
    flags.push(...(await requiredLineageFlags(db, run)));
  return flags;
}

/** One column of a run's build: its declared tags and those its type cannot take. */
export type RunColumn = { tags: string[]; unfit: string[] };

/**
 * The column tags the lineage step of a run recorded before its publish
 * (policy_tag_lineage_column). With `declares` false no column declares a
 * tag and none is listed; otherwise every raw and dbt column of the build is
 * listed by catalog node id folded, untagged ones with no tags, and a column
 * that is not listed was not in the run's build.
 *
 * `relations` holds, for each mart, the relation publish serves it as, its
 * dbt alias, the name a compiled plan reads: relation → the dbt models it
 * is, folded. A node id names the model, as the catalog does. Several models
 * mean the runs in force serve the relation as different models. A run
 * recorded before the record kept relations (migration 0119) lists none: it
 * serves each mart under the model's own name, as far as anyone can tell.
 * `unrelated` says a run in force that declares a tag is such a run, so which
 * model a relation is stays a guess.
 */
export type RunColumns = {
  declares: boolean;
  columns: Map<string, RunColumn>;
  relations: Map<string, Set<string>>;
  unrelated?: boolean;
};

const tagNames = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String).sort() : [];

/** The column tags of one run, or null when its lineage step left no record. */
export async function runColumnTags(
  db: Queryable,
  run: string | null,
): Promise<RunColumns | null> {
  if (run === null) return null;
  const { rows } = await db.query<{
    declares: boolean;
    node_id: string | null;
    tags: unknown;
    unfit: unknown;
    relation: string | null;
  }>(
    "select l.declares_tags as declares, c.node_id, c.tags, c.unfit, c.relation from policy_tag_lineage l left join policy_tag_lineage_column c on c.run_id = l.run_id where l.run_id = $1::uuid order by c.node_id",
    [run],
  );
  const [first] = rows;
  if (first === undefined) return null;
  const columns = new Map<string, RunColumn>();
  const relations = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.node_id === null) continue;
    const id = row.node_id.toLowerCase();
    columns.set(id, {
      tags: tagNames(row.tags),
      unfit: tagNames(row.unfit),
    });
    // A mart's column: `dbt_column:<model>.<column>`, served as `relation`.
    if (row.relation !== null && id.startsWith("dbt_column:")) {
      const owner = id.slice("dbt_column:".length);
      const model = owner.slice(0, owner.indexOf("."));
      addRelation(relations, row.relation.toLowerCase(), [model]);
    }
  }
  return { declares: first.declares, columns, relations };
}

const addRelation = (
  into: Map<string, Set<string>>,
  relation: string,
  models: Iterable<string>,
) => {
  const known = into.get(relation) ?? new Set<string>();
  for (const model of models) known.add(model);
  into.set(relation, known);
};

/**
 * The lineage of the generations in force (runsInForce): their runs, their
 * flags and the union of their columns' tags. Before the first publish
 * nothing is served: no run, no flags, no columns. A run in force with no
 * record, in a project that declares a policy tag, is refused. A column
 * listed by any run in force is recorded, with the tags of every run that
 * lists it; `declares` holds when any run declares a tag. `inForce`, when
 * given, is the caller's own read of the runs in force, so the masking and
 * the stamp it later confirms come from one snapshot (round 7, general L5).
 */
export async function servedRunLineage(
  db: Queryable,
  inForce?: RunsInForce,
): Promise<{
  run: string | null;
  flags: RunFlag[];
  columns: RunColumns | null;
}> {
  const runs = inForce?.runs ?? (await runsInForce(db));
  if (runs.length === 0) return { run: null, flags: [], columns: null };
  const flags: RunFlag[] = [];
  let columns: RunColumns | null = null;
  // A declaring run that records dbt columns and no relation was recorded
  // before 0119: it may serve any relation as the model of that name.
  let unrelated = false;
  for (const run of runs) {
    flags.push(...(await requiredLineageFlags(db, run)));
    const recorded = await runColumnTags(db, run);
    if (recorded === null) continue;
    columns ??= { declares: false, columns: new Map(), relations: new Map() };
    columns.declares ||= recorded.declares;
    for (const [relation, models] of recorded.relations)
      addRelation(columns.relations, relation, models);
    unrelated ||=
      recorded.declares &&
      recorded.relations.size === 0 &&
      [...recorded.columns.keys()].some((id) => id.startsWith("dbt_column:"));
    for (const [id, column] of recorded.columns) {
      const before = columns.columns.get(id);
      columns.columns.set(
        id,
        before === undefined
          ? column
          : {
              tags: [...new Set([...before.tags, ...column.tags])].sort(),
              unfit: [...new Set([...before.unfit, ...column.unfit])].sort(),
            },
      );
    }
  }
  // Such a run serves each relation as its own name, so a relation another
  // run in force serves as a different model is served as two, and refused.
  if (unrelated && columns !== null) {
    columns.unrelated = true;
    for (const [relation, models] of columns.relations) models.add(relation);
  }
  return {
    run: runs.map((run) => run ?? "no run").join("+"),
    flags,
    columns,
  };
}

/**
 * The refusal of an answer that reads a relation or column the lineage step
 * of the run it serves did not record: its tags are unknown, so it is never
 * served clear.
 */
export function columnUnrecorded(
  run: string | null,
  name: string,
  suggestion = "Read only models dbt builds, or run the chain (mb run chain) so the policy_tag_lineage step records the new generation, then retry.",
): ServiceError {
  return new ServiceError(
    503,
    "unavailable",
    `The served generation's policy tag lineage record does not list ${name.slice(0, 256)}, so the api cannot tell which policy tags it declares.`,
    5,
    {
      field: name.slice(0, 256),
      value: run ?? "no run",
      rule: `Every data exit reads the declared tags the policy_tag_lineage step recorded for the runs in force (${run ?? "no run"}); a relation or column none of them recorded is refused, as catalog_unavailable, in a project that declares a policy tag.`,
      suggestion,
    },
  );
}

/**
 * The flags of dbt columns, by `<model>.<column>` folded. With two runs in
 * force a column keeps the flags of both: one run's may count for its model
 * alone where the other's counts for every column of the name (flagCounts).
 */
export function dbtColumnFlags(
  flags: readonly RunFlag[],
): Map<string, LineageFlag[]> {
  const found = new Map<string, LineageFlag[]>();
  for (const flag of flags)
    if (flag.nodeId.startsWith("dbt_column:"))
      found.set(flag.column, [
        ...(found.get(flag.column) ?? []),
        ...flag.flags,
      ]);
  return found;
}
