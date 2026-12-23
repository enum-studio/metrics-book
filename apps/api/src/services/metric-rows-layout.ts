import type { ShowDataset, ShowField } from "../semantic/types.js";
import type { RowSchema } from "./catalog.js";
import type { PolicyTagNote } from "./catalog-shapes.js";
import { GROUPABLE_MASKS } from "./masking.js";
import type { RowsChoice } from "./metric-rows-choice.js";
import { type Joins, joinsOf, type Step } from "./metric-rows-joins.js";
import type { How, ModelPair, Part, RowList } from "./metric-rows-plan.js";
import type { RowsAnswer, RowsFilter } from "./metric-rows-shapes.js";

/**
 * What a list of rows shows of each row, and what it may not show this reader
 * (docs/specs/2026-12-16-rows-behind-a-number.md, R3 and R5).
 */

/** A project that chooses nothing. */
export const NO_CHOICE: RowsChoice = {
  columns: () => undefined,
  named: () => undefined,
  entity: () => undefined,
  ruled: () => [],
  open: () => Promise.resolve(new Set()),
};

/** One answer's most columns. */
const MAX_COLUMNS = 50;
/** The most a screen shows, what the row adds included. A choice is of one fewer. */
export const SHOWN_COLUMNS = 8;

export type Field = RowSchema["models"][number]["fields"][number];
export type Column = NonNullable<RowsAnswer["rows"]>["columns"][number] & {
  aql: string;
  /** Whether taking it can lose a row (metric-rows-joins.ts). */
  loses: boolean;
  /** Whether the query joins another model for it. */
  joined: boolean;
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
 * The parts as a reader knows them: by the metric or measure they are, or whose
 * rows they keep some of. Only the metric itself has the metric's name, so a
 * caller can tell the two apart. A part that keeps some rows of a metric says
 * so in its name, and in its label where another part has the same one.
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
  const narrowed = ({ part }: Named) =>
    part.kind === "list" && part.name === null && part.narrows !== null;
  const named = parts.map((part, index): Named => {
    if (part.name === metric.name)
      return {
        name: metric.name,
        label: metric.label ?? metric.name,
        format: metric.format,
        part,
      };
    const whole = part.name === null ? undefined : known.get(part.name);
    const some =
      part.kind === "list" && part.name === null && part.narrows !== null
        ? known.get(part.narrows)
        : undefined;
    const field = whole ?? some;
    // A part no metric names is known by the field it counts or the first one
    // it adds up. A field only a condition names says nothing of the value.
    // One without a list is known by the first metric its expression names.
    const read =
      field !== undefined
        ? ""
        : part.kind === "list"
          ? (part.of ??
            part.reads.find((each) => !part.conditions.includes(each)) ??
            part.reads[0] ??
            "")
          : (part.aql
              .match(/[A-Za-z_][\w.]*/gu)
              ?.find((word) => known.has(word)) ?? "");
    const measured = known.get(read) ?? fields.get(read);
    const base =
      some !== undefined
        ? `${some.name}_filtered`
        : (field?.name ?? measured?.name ?? `part_${String(index + 1)}`);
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
  return named.map((each) => {
    const alike = named.filter(({ label }) => label === each.label);
    if (alike.length === 1 || !narrowed(each)) return each;
    const some = alike.filter(narrowed);
    const which = some.length === 1 ? "" : ` ${String(some.indexOf(each) + 1)}`;
    return { ...each, label: `${each.label} (filtered${which})` };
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
 * Which joined columns a list takes: every one it may, those whose join loses
 * no row, or none but those of the row's own model.
 */
export type Taken = "all" | "lossless" | "own";
export type Layout = {
  key: Field;
  columns: Column[];
  /** The labels of columns this reader may not have. */
  hidden: string[];
  /** The fields whose columns are left out because of `taken`. */
  dropped: Field[];
};

export const labelOf = ({ label, name }: Pick<Field, "label" | "name">) =>
  label ?? name;

/**
 * The columns of a list. Without a choice: the key, the date the period
 * filters on, what the row adds, then the model's visible dimensions as the
 * project wrote them, with a name in the place of an id where an entity page
 * declares one. With one: the chosen columns, what the row adds, and after them
 * the rest, which the CSV alone holds.
 *
 * A column of another model is taken only where every join on the way finds at
 * most one row, so none can repeat a row as declared, where no second way leads
 * there, and where the query of this reader may make those joins. The rows of a
 * distinct count are the things counted, and their columns those of the model
 * the counted field points at.
 */
export function layOut(
  {
    name,
    label,
    format,
    part,
  }: { name: string; label: string; format: string | null; part: RowList },
  filters: readonly RowsFilter[],
  definition: ShowDataset,
  schema: RowSchema,
  fields: ReadonlyMap<string, Field>,
  choice: Omit<RowsChoice, "open" | "ruled" | "columns"> & {
    /** The columns chosen for a model's rows, for the metric asked for. */
    columns: (model: string) => readonly string[] | undefined;
    ruled: readonly string[];
  },
  taken: Taken = "all",
): Layout | null {
  // What is not told of every join leaves no way that is surely the only one.
  const catalogued = !schema.truncated && schema.unsure_joins !== null;
  const told = catalogued && part.switches !== null;
  const joins = joinsOf(
    schema.relationships,
    [...(schema.unsure_joins ?? []), ...(part.switches ?? [])],
    schema.interval_joins,
  );
  // anfra works a dimension out over the dataset's joins, whatever the number sets.
  const declared = joinsOf(
    schema.relationships,
    schema.unsure_joins ?? [],
    schema.interval_joins,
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
  /** The join to the one thing each value of a field names, by its key. */
  const toThing = (at: string) =>
    joins
      .from(at)
      .find(
        ({ to }) =>
          keyOf(to.model).length === 1 && keyOf(to.model)[0]?.name === to.field,
      );
  const thingOf = (at: string) => toThing(at)?.to;
  const toCounted = part.counted === null ? undefined : toThing(part.counted);
  const counted = toCounted?.to;
  const source = part.counted === null ? part.model : (counted?.model ?? "");

  // anfra writes a time of day with a function the row rule proof does not
  // read, and one such column would refuse the whole list.
  const listable = (field: Field) =>
    namesRows(field) && !(schema.row_scoped && field.type === "datetime");
  const open = (at: { model: string; field: string }) => {
    const field = fields.get(`${at.model}.${at.field}`);
    return (
      field !== undefined && !field.locked && maskOf(field.tags) === undefined
    );
  };
  const modelOf = (at: string) => at.slice(0, at.indexOf("."));
  /**
   * The joins from a row to a field, or null where there is no one way. A list
   * of things counted joins from the rows that name them, so its columns are
   * theirs only through that join: an order has a country of its own, which is
   * not its customer's. A number may take other joins than its dataset's, such
   * as to an order's recipient and not its buyer, and the list takes the same.
   */
  const wayTo = (at: string): readonly Step[] | null => {
    if (part.counted === null && modelOf(at) === part.model) return [];
    const way = joins.way(part.model, modelOf(at));
    if (!told || !way?.only) return null;
    return part.counted === null ||
      (toCounted !== undefined && way.steps.includes(toCounted))
      ? way.steps
      : null;
  };
  const measures = new Map<string, readonly string[] | null>(
    schema.models.flatMap((model) =>
      Object.entries(model.measures).map(
        ([name, reads]) => [`${model.name}.${name}`, reads] as const,
      ),
    ),
  );
  /** What the definition of a field or a measure names, or null if not certain. */
  const namedBy = (at: string): readonly string[] | null => {
    const field = fields.get(at);
    return field === undefined ? (measures.get(at) ?? null) : field.reads;
  };
  /**
   * Each step from a model to another that a field's definition takes, through
   * the fields it names and the measures of their own model, or null where it
   * names another model's measure or anything that is not certain.
   */
  const readsOver = (at: string): ModelPair[] | null => {
    // A set yields what is added to it while it is walked.
    const read = new Set([at]);
    const steps = new Map<string, ModelPair>();
    for (const each of read) {
      const named = namedBy(each);
      if (named === null) return null;
      for (const name of named) {
        const [from, to] = [modelOf(each), modelOf(name)];
        if (!fields.has(name) && to !== from) return null;
        read.add(name);
        if (to !== from) steps.set(`${from} ${to}`, [from, to]);
      }
    }
    return [...steps.values()];
  };
  type Way = { model: string; steps: readonly Step[] };
  /**
   * The way to a field's model and those its definition takes on from there, or
   * null where one is not sure. Only the way from the model that names a field
   * decides, as anfra takes no other: a customer's country is not the one an
   * order ships to, though the orders lead to both. A definition may also add up
   * the rows of a model that leads to its own, which loses no row.
   */
  const waysTo = (at: string): Way[] | null => {
    // What a cut catalog does not hold may be what a name stands for.
    if (!catalogued && namedBy(at)?.length !== 0) return null;
    const own = wayTo(at);
    const read = readsOver(at);
    if (own === null || read === null) return null;
    const ways: Way[] = [{ model: modelOf(at), steps: own }];
    for (const [from, model] of read) {
      const on = declared.way(from, model);
      const back = declared.way(model, from);
      if (on?.only) ways.push({ model, steps: on.steps });
      else if (back?.only)
        ways.push({
          model,
          steps: back.steps.map((step) => ({ ...step, loses: false })),
        });
      else return null;
    }
    return ways;
  };
  /**
   * Whether taking a column can lose a row. A row rule already asks for every
   * row that the way to its model passes, so no more are lost there.
   */
  const losesOn = (at: string) =>
    (waysTo(at) ?? []).some(
      ({ model, steps }) =>
        steps.some((step) => step.loses) &&
        !(
          schema.row_scoped &&
          choice.ruled.some((ruled) => {
            const way = joins.way(part.model, ruled);
            return way?.only && way.steps.some(({ to }) => to.model === model);
          })
        ),
    );
  /**
   * Whether this reader's list may have a column, and why not: there is none
   * here, it is hidden from them, or `taken` leaves it out.
   */
  const standing = (at: string): "taken" | "absent" | "hidden" | "dropped" => {
    const field = fields.get(at);
    const ways = waysTo(at);
    if (field === undefined || ways === null) return "absent";
    if (!listable(field)) return "hidden";
    const joined = ways.filter(({ steps }) => steps.length > 0);
    if (joined.length === 0) return "taken";
    // No query may join on a masked field. Under row rules it may join only
    // what leads to every model a rule reads (row-plan.ts).
    if (
      !joined.every(({ steps }) =>
        steps.every(({ from, to }) => open(from) && open(to)),
      )
    )
      return "hidden";
    if (
      schema.row_scoped &&
      (choice.ruled.length === 0 ||
        !joined.every(({ model }) =>
          choice.ruled.every(
            (ruled) => ruled === model || joins.way(model, ruled) !== null,
          ),
        ))
    )
      return "hidden";
    return taken === "own" || (taken === "lossless" && losesOn(at))
      ? "dropped"
      : "taken";
  };

  const names = new Set<string>();
  const alias = (wanted: string) => {
    let free = wanted;
    for (let count = 2; names.has(free); count++)
      free = `${wanted}_${String(count)}`;
    names.add(free);
    return free;
  };
  const columns: Column[] = [];
  const hidden: string[] = [];
  const dropped: Field[] = [];
  const listed = new Set<string>();
  /** Adds a field's column where the list may have it. */
  const add = (
    at: string,
    shown: boolean,
    role: Column["role"] = "other",
  ): Column | undefined => {
    const field = fields.get(at);
    if (field === undefined || listed.has(at) || columns.length >= MAX_COLUMNS)
      return undefined;
    // A date is the row's own by the period. One worked out from others is held
    // to the rule of any column.
    const held =
      role === "other" || (role === "date" && namedBy(at)?.length !== 0);
    const found = held ? standing(at) : "taken";
    if (found === "absent") return undefined;
    listed.add(at);
    if (found !== "taken") {
      if (found === "dropped") dropped.push(field);
      // The catalog names no hidden field, so the answer does not either.
      else if (!field.hidden) hidden.push(labelOf(field));
      return undefined;
    }
    const column: Column = {
      name: alias(field.name),
      label: labelOf(field),
      field: at,
      type: field.type,
      format: field.format,
      role,
      mask: null,
      shown,
      link: null,
      aql: at,
      loses: held && losesOn(at),
      joined: held && (waysTo(at) ?? []).some(({ steps }) => steps.length > 0),
    };
    columns.push(column);
    return column;
  };
  const addValue = () => {
    columns.push({
      name: alias(name),
      label,
      field: null,
      type: null,
      format,
      role: "value",
      mask: null,
      // Each row of a count adds 1, which says nothing.
      shown: part.how !== "count" && part.how !== "distinct",
      link: null,
      aql: part.aql,
      loses: false,
      joined: false,
    });
  };

  const period =
    part.counted === null
      ? filters.find((filter) => filter.operator === "between")
      : undefined;
  const dated =
    period && periodField(period.field, part, schema.relationships, joins);
  const datedField = dated ? fields.get(dated) : undefined;
  const date = dated && datedField && listable(datedField) ? dated : undefined;
  // The counted field and the key it points at are one value.
  const thing = counted && `${counted.model}.${counted.field}`;

  const chosen = choice.columns(source);
  if (chosen !== undefined) {
    for (const at of chosen)
      if (at === keyField || at === thing) add(keyField, true, "key");
      else add(at, true, at === date ? "date" : "other");
    // None of them is this reader's: what names the row stands alone.
    if (columns.length === 0) add(keyField, true, "key");
    addValue();
  }
  add(keyField, chosen === undefined, "key");
  if (thing !== undefined) listed.add(thing);
  if (date !== undefined) add(date, chosen === undefined, "date");
  if (chosen === undefined) addValue();

  // What the row names elsewhere comes first, such as an order line's order.
  // Those fields are often hidden, which anfra's own answer leaves out.
  const links = (
    schema.models.find((each) => each.name === source)?.fields ?? []
  ).flatMap(({ name: each, hidden: unlisted }) => {
    const at = `${source}.${each}`;
    const to = unlisted ? thingOf(at) : undefined;
    return to && fields.get(`${to.model}.${to.field}`)?.type !== "date"
      ? [at]
      : [];
  });
  const own = (
    definition.models?.find((model) => model.name === source)?.fields ?? []
  ).flatMap(({ name: each, role, hidden: unlisted }) =>
    role === "dimension" && !unlisted ? [`${source}.${each}`] : [],
  );
  /**
   * The field that names what an id points at, where its entity page declares
   * one and taking it can lose no row. A name is a default, so anything else
   * leaves the id as it is. A policy tag on the name or the id may mean a
   * person, who is named only where the project chose to, whoever reads it.
   */
  const nameOf = (at: string): string | undefined => {
    const to = thingOf(at);
    const page = to && choice.entity(`${to.model}.${to.field}`);
    if (page === undefined || modelOf(page.label) !== to?.model)
      return undefined;
    const untagged = [page.label, page.key, at].every(
      (each) => fields.get(each)?.tags.length === 0,
    );
    return untagged &&
      !losesOn(page.label) &&
      !listed.has(page.label) &&
      standing(page.label) === "taken" &&
      standing(at) === "taken"
      ? page.label
      : undefined;
  };
  for (const at of new Set([...links, ...own])) {
    const named = chosen === undefined && !listed.has(at) && nameOf(at);
    if (named) add(named, true);
    add(at, chosen === undefined && !named);
  }
  // The screen has room for this many; the CSV holds them all.
  for (const column of columns
    .filter(({ shown }) => shown)
    .slice(SHOWN_COLUMNS))
    column.shown = false;

  for (const column of columns.filter(({ shown }) => shown)) {
    const page = column.field === null ? undefined : choice.named(column.field);
    if (page === undefined || column.field === null) continue;
    const last = wayTo(column.field)?.at(-1);
    const pointing =
      last && `${last.to.model}.${last.to.field}` === page.key
        ? `${last.from.model}.${last.from.field}`
        : undefined;
    const held =
      columns.find(({ field }) => field === page.key) ??
      columns.find(({ field }) => field !== null && field === pointing) ??
      (page.key === thing
        ? columns.find(({ role }) => role === "key")
        : standing(page.key) === "taken"
          ? add(page.key, false)
          : undefined);
    const clear = [column, held].every(
      (each) =>
        each !== undefined &&
        maskOf(fields.get(each.field ?? "")?.tags ?? []) === undefined,
    );
    if (held !== undefined && clear)
      column.link = { page: page.page, key: held.name };
  }
  return { key, columns, hidden, dropped };
}

/**
 * The field that dates a row: the filtered one when it is the row's own, the
 * row's own field that points at it, or the filtered one again when each row
 * finds one value of it. A date reached the other way round, as a month's days
 * are from the month, would repeat the row, so there is none. Nor is there one
 * where the number sets a join on the way: its date may be another of the row's.
 * Beside an interval join the filter may take that one, which finds many days.
 */
function periodField(
  filtered: string,
  { model, switches }: Pick<RowList, "model" | "switches">,
  relationships: RowSchema["relationships"],
  joins: Joins,
): string | null {
  if (filtered.startsWith(`${model}.`)) return filtered;
  const of = filtered.slice(0, filtered.indexOf("."));
  const way = joins.way(model, of);
  if (way?.beside) return null;
  if (switches?.length !== 0 && !(switches && way?.only)) return null;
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
  return reached.has(of) ? filtered : null;
}
