import type { ShowDataset, ShowField } from "../semantic/types.js";
import type { RowSchema } from "./catalog.js";
import type { PolicyTagNote } from "./catalog-shapes.js";
import { GROUPABLE_MASKS } from "./masking.js";
import type { How, Part, RowList } from "./metric-rows-plan.js";
import type { RowsAnswer, RowsFilter } from "./metric-rows-shapes.js";

/**
 * What a list of rows shows of each row, and what it may not show this reader
 * (docs/specs/2026-12-16-rows-behind-a-number.md, R3 and R5).
 */

/** One answer's most columns. */
const MAX_COLUMNS = 50;

export type Field = RowSchema["models"][number]["fields"][number];
export type Column = NonNullable<RowsAnswer["rows"]>["columns"][number] & {
  aql: string;
};
export const maskOf = (tags: readonly PolicyTagNote[]) =>
  tags.find((tag) => tag.masked && !GROUPABLE_MASKS.has(tag.mask)) ??
  tags.find((tag) => tag.masked);
/**
 * Whether equal rows stay equal under the field's mask, so it can name a row.
 * A masked field that is worked out never does: it may hold a total over the
 * masked column, which a query shows in the clear under `aggregates: allowed`,
 * and the catalog does not say which ones do.
 */
export const namesRows = ({ tags, locked, calculated }: Field) =>
  !locked &&
  tags.every(
    (tag) => !tag.masked || (!calculated && GROUPABLE_MASKS.has(tag.mask)),
  );
/**
 * The filter a caller may not pick rows by, with its tag, or null when there is
 * none. A lock hides a field without a tag to name.
 */
export function hiddenFilter(
  filters: readonly RowsFilter[],
  fields: ReadonlyMap<string, Field>,
): { tag: PolicyTagNote | null } | null {
  for (const filter of filters) {
    const field = fields.get(filter.field);
    const tag = field && maskOf(field.tags);
    if (tag !== undefined || field?.locked) return { tag: tag ?? null };
  }
  return null;
}

export type Named = {
  name: string;
  label: string;
  format: string | null;
  part: Part;
};

/** What a part no metric names is of the field it reads; a sum is the field's own. */
const OF: Partial<Record<How, string>> = {
  count: "Count of",
  distinct: "Distinct count of",
  average: "Average of",
  median: "Median of",
  lowest: "Lowest of",
  highest: "Highest of",
};

/**
 * The parts as a reader knows them: by the metric or measure they are. Only
 * the metric itself has the metric's name, so a caller can tell the two apart.
 */
export function describeParts(
  parts: readonly Part[],
  definition: ShowDataset,
  fields: ReadonlyMap<string, Field>,
  metric: { name: string; label: string | null; format: string | null },
): Named[] {
  const known = new Map<string, ShowField>([
    ...(definition.models ?? []).flatMap((model) =>
      model.fields.map(
        (field) => [`${model.name}.${field.name}`, field] as const,
      ),
    ),
    ...(definition.metrics ?? []).map((field) => [field.name, field] as const),
  ]);
  const used = new Set([metric.name]);
  return parts.map((part, index) => {
    if (part.name === metric.name)
      return {
        name: metric.name,
        label: metric.label ?? metric.name,
        format: metric.format,
        part,
      };
    const field = part.name === null ? undefined : known.get(part.name);
    // A part no metric names is known by the first field it adds up.
    // One without a list is known by the first metric its expression names.
    const read =
      field !== undefined
        ? ""
        : part.kind === "list"
          ? (part.reads[0] ?? part.of ?? "")
          : (part.aql
              .match(/[A-Za-z_][\w.]*/gu)
              ?.find((word) => known.has(word)) ?? "");
    const measured = known.get(read) ?? fields.get(read);
    const base = field?.name ?? measured?.name ?? `part_${String(index + 1)}`;
    let name = base;
    for (let count = 2; used.has(name); count++)
      name = `${base}_${String(count)}`;
    used.add(name);
    const source = field ?? measured;
    const label = source?.label ?? source?.name ?? `Part ${String(index + 1)}`;
    const of =
      field === undefined && measured !== undefined && part.kind === "list"
        ? OF[part.how]
        : undefined;
    return {
      name,
      label: of === undefined ? label : `${of} ${label}`,
      format: typeof field?.format === "string" ? field.format : null,
      part,
    };
  });
}

/**
 * What a list would give away: the masked tag behind the value, with no tag
 * where a lock and not a mask hides it, or null when it gives nothing away.
 *
 * A masked tag elsewhere on the model is no reason to refuse: the list's own
 * query masks or refuses that column. What counts is what this number reads,
 * and three readings have to agree that it is nothing masked:
 * - `behind`, from the plan anfra compiled and the api proved: the masked tags
 *   on the columns whose values reach the number, and those of a measure or
 *   metric it names that sit on no column. The proof refuses a condition on a
 *   masked column itself, whoever wrote it. It lets a condition on a total over
 *   one pass where the tag's `aggregates` allow that total, so it does not
 *   speak for the caller's filters: metric-rows.ts checks each of those.
 * - the tags the catalog gives each field the definition names, in its value
 *   and in its conditions. A field there carries the tags of everything it is
 *   worked out from, or every tag of its model where that cannot be told.
 * - `masked`, every masked tag on any model the plan touches. Where the plan
 *   shows no column behind the number, or the catalog does not show a field it
 *   reads, any tag here refuses.
 *
 * A count is the one use of a masked field that tells nothing: each of its
 * rows adds 1. So the tags of the field it counts are no reason, and any other
 * still is.
 */
export function exposes(
  part: RowList,
  masked: readonly string[],
  behind: readonly string[] | undefined,
  fields: ReadonlyMap<string, Field>,
): { tag: PolicyTagNote | null } | null {
  const note = (name: string): { tag: PolicyTagNote } => ({
    tag: [...fields.values()]
      .flatMap((field) => field.tags)
      .find((each) => each.name === name) ?? {
      name,
      description: null,
      masked: true,
      mask: "deny",
    },
  });
  const [first] = masked;
  for (const name of part.reads) {
    const field = fields.get(name);
    if (field === undefined) {
      if (first !== undefined) return note(first);
      continue;
    }
    if (field.locked) return { tag: null };
    const tag = field.tags.find(
      (each) => each.masked || masked.includes(each.name),
    );
    if (tag !== undefined) return { tag };
  }
  if (first === undefined) return null;
  if (behind === undefined) return note(first);
  const counted = part.of === null ? undefined : fields.get(part.of);
  const own = new Set(counted?.tags.map((tag) => tag.name));
  const told = behind.find((tag) => !own.has(tag));
  return told === undefined ? null : note(told);
}

/**
 * The columns of a list: the key, the date the period filters on, what the row
 * adds, then the model's visible dimensions as the project wrote them. Every
 * column is a field of the row's own model, so none can repeat a row. There are
 * two exceptions: a date each row finds one of (periodField), and a distinct
 * count, whose rows are the things counted and whose columns are those of the
 * model the counted field points at.
 */
export function layOut(
  { name, label, part }: { name: string; label: string; part: RowList },
  filters: readonly RowsFilter[],
  definition: ShowDataset,
  schema: RowSchema,
  fields: ReadonlyMap<string, Field>,
): { key: Field; columns: Column[]; hidden: string[] } | null {
  const pointsAt = (from: string) =>
    schema.relationships.flatMap(({ from: end, to, active, cardinality }) =>
      active && `${end.model}.${end.field}` === from
        ? [{ model: to.model, field: to.field, cardinality }]
        : active &&
            cardinality === "one_to_one" &&
            `${to.model}.${to.field}` === from
          ? [{ model: end.model, field: end.field, cardinality }]
          : [],
    );
  const keyOf = (model: string) =>
    schema.models
      .find((each) => each.name === model)
      ?.fields.filter((field) => field.primary_key) ?? [];
  const [ownKey, another] = keyOf(part.model);
  const keyField =
    part.counted ??
    (ownKey === undefined || another !== undefined
      ? null
      : `${part.model}.${ownKey.name}`);
  const key = keyField === null ? undefined : fields.get(keyField);
  if (keyField === null || key === undefined) return null;

  // anfra writes a time of day with a function the row rule proof does not
  // read, and one such column would refuse the whole list.
  const listable = (field: Field) =>
    namesRows(field) && !(schema.row_scoped && field.type === "datetime");
  const names = new Set<string>();
  const alias = (wanted: string) => {
    let name = wanted;
    for (let count = 2; names.has(name); count++)
      name = `${wanted}_${String(count)}`;
    names.add(name);
    return name;
  };
  const columnOf = (
    field: Field,
    at: string,
    role: Column["role"],
  ): Column => ({
    name: alias(field.name),
    label: field.label ?? field.name,
    field: at,
    type: field.type,
    role,
    mask: null,
    aql: at,
  });
  const hidden: string[] = [];
  const columns = [columnOf(key, keyField, "key")];
  const taken = new Set([keyField]);

  let source = part.model;
  let joined = true;
  if (part.counted !== null) {
    // The counted thing's own columns, where each value finds one row.
    const entity = pointsAt(part.counted).find(
      ({ model, field }) =>
        keyOf(model).length === 1 && keyOf(model)[0]?.name === field,
    );
    source = entity?.model ?? "";
    if (entity) {
      const found = fields.get(`${entity.model}.${entity.field}`);
      taken.add(`${entity.model}.${entity.field}`);
      // They are joined on the counted field, and no query may join on a
      // masked one, so its stand-ins are listed alone.
      joined = [key, found].every(
        (end) =>
          end !== undefined && !end.locked && maskOf(end.tags) === undefined,
      );
    }
  } else {
    const period = filters.find((filter) => filter.operator === "between");
    const date =
      period && periodField(period.field, part.model, schema.relationships);
    const field = date ? fields.get(date) : undefined;
    if (date && field && !taken.has(date) && listable(field)) {
      taken.add(date);
      columns.push(columnOf(field, date, "date"));
    }
  }
  columns.push({
    name: alias(name),
    label,
    field: null,
    type: null,
    role: "value",
    mask: null,
    aql: part.aql,
  });
  // What the row names elsewhere comes first, such as an order line's order.
  // Those fields are often hidden, which anfra's own answer leaves out.
  const links = (
    schema.models.find((each) => each.name === source)?.fields ?? []
  )
    .filter(
      ({ name: each, hidden: unlisted }) =>
        unlisted &&
        pointsAt(`${source}.${each}`).some(
          ({ model, field }) =>
            keyOf(model)[0]?.name === field &&
            fields.get(`${model}.${field}`)?.type !== "date",
        ),
    )
    .map((each) => each.name);
  const shown = (
    definition.models?.find((model) => model.name === source)?.fields ?? []
  ).flatMap(({ name: each, role, hidden: unlisted }) =>
    role === "dimension" && !unlisted ? [each] : [],
  );
  for (const each of new Set([...links, ...shown])) {
    if (columns.length >= MAX_COLUMNS) break;
    const at = `${source}.${each}`;
    const field = fields.get(at);
    if (field === undefined || taken.has(at)) continue;
    if (!joined || !listable(field)) {
      hidden.push(field.label ?? field.name);
      continue;
    }
    columns.push(columnOf(field, at, "other"));
  }
  return { key, columns, hidden };
}

/**
 * The field that dates a row: the filtered one when it is the row's own, the
 * row's own field that points at it, or the filtered one again when each row
 * finds one value of it. A date reached the other way round, as a month's days
 * are from the month, would repeat the row, so there is none.
 */
function periodField(
  filtered: string,
  model: string,
  relationships: RowSchema["relationships"],
): string | null {
  if (filtered.startsWith(`${model}.`)) return filtered;
  const active = relationships.filter((each) => each.active);
  const joined = active.find(
    ({ from, to }) =>
      from.model === model && `${to.model}.${to.field}` === filtered,
  );
  if (joined !== undefined) return `${model}.${joined.from.field}`;
  // A set yields what is added to it while it is walked.
  const reached = new Set([model]);
  for (const each of reached)
    for (const { from, to, cardinality } of active) {
      if (from.model === each) reached.add(to.model);
      if (to.model === each && cardinality === "one_to_one")
        reached.add(from.model);
    }
  return reached.has(filtered.slice(0, filtered.indexOf(".")))
    ? filtered
    : null;
}
