import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import {
  admit,
  type Admission,
  type Admitted,
  type Asked,
  columnsRead,
  type CountedTotals,
  mayRun,
  type Press,
  questionOf,
  type Sources,
  submit,
  type Submitted,
  submittedOf,
  Undecided,
} from "../access/action-decide.js";
import { unitsOf } from "../access/action-question.js";
import { choicesIn, type ReadAnswer } from "./action-choices.js";
import { createActionRests } from "./action-rests.js";
import type { AttributeValue, Authorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  CatalogRecordType,
} from "../access/page-catalog.js";
import {
  DENIED,
  NO_LIMIT,
  type PlanReading,
  UNREAD,
} from "../access/plan-limits.js";
import { assignedTexts, type Principal } from "../access/principal.js";
import {
  actionKeyDimension,
  actionRowVisible,
  readActionRow,
  readForKey,
  namedIn,
  NO_ROW,
  readShownRow,
  rowRulesPublished,
  withoutRowRules,
} from "./action-row-scope.js";
import {
  rowDigest,
  rowTooLarge,
  type ShownColumn,
  type ShownRow,
} from "./action-row-shown.js";
import {
  type ActionLimits,
  capsOf,
  limitsOf,
  limitsReading,
  type SaidLimits,
} from "./action-limits-shown.js";
import { columnsStaying, keysMayLeave } from "./part-keys.js";
import {
  type DatasetCatalog,
  type QueryService,
  ServiceError,
  unavailable,
} from "./query.js";
import type { ReadPool } from "./catalog.js";
import { leftInTotals } from "./action-totals.js";
import { recordDatasets } from "./records.js";
import { notFound } from "./service-error.js";

/** A press as the api meets it: the reads for it are audited under its request. */
export type Request = Press & {
  requestId: string;
  /**
   * The send has left once and waited. Its choices were held to their answer then,
   * and that answer is kept a day, which a wait may outlast.
   */
  left?: boolean;
};
/** What names the metric or the record, before the body is read as a whole. */
type Target = { record_id?: string; metric?: string };

/**
 * The refusals that say no to this person or this row. Any other failure says
 * nothing of them: the query service answers 400 also for a mart that is not
 * built, a full disk and an engine that is busy.
 */
const refuses = (error: unknown) =>
  error instanceof ServiceError &&
  (error.status === 404 ||
    error.code.startsWith("masked_field_") ||
    error.code.startsWith("row_scoped_"));

/**
 * The published row rules and this api's own differ, from a deployment until
 * the next publish. Whether the row is theirs is not known until then.
 */
class RowRulesUnpublished extends Error {
  override readonly name = "RowRulesUnpublished";
}

/**
 * The reading with what `within` adds. A press is refused to somebody who was
 * given no such value, and to anyone who types another than their own.
 */
function heldWithin(
  principal: Principal,
  action: CatalogAction,
  reading: PlanReading,
): PlanReading {
  if ("records" in action.target || !reading.allowed) return reading;
  const names = action.fields.flatMap(({ within }) => within ?? []);
  if (names.length === 0) return reading;
  return names.every(
    (name) => assignedTexts(principal.attributes, name).length > 0,
  )
    ? { ...reading, more: true }
    : DENIED;
}

/** Whether a press names a row: one on a metric, or about nothing, has none. */
export const startsFromRow = (
  action: CatalogAction,
  type: CatalogRecordType | undefined,
): boolean =>
  type?.attach === undefined &&
  action.starts_from !== "nothing" &&
  action.entity !== undefined;

/** Whether a send of the action waits until the api asked again and released it. */
export const needsRelease = (
  action: Pick<CatalogAction, "policy" | "fields">,
): boolean =>
  action.policy !== undefined ||
  action.fields.some(
    (field) =>
      field.within !== undefined ||
      field.type === "row" ||
      field.options_from !== undefined,
  );

/**
 * What a press is decided with, from Postgres, the semantic layer and Cerbos. The
 * order of the questions is `action-decide.ts`'s. A press asks them, and the
 * release of a send that waited asks them again. They write nothing: the caller
 * records the decision.
 */
export function createActionDecision({
  pool,
  authorizer,
  catalog,
  queries,
  digestKey = randomBytes(32),
  actions = [],
  answered,
}: {
  pool: Pick<Pool, "query"> & ReadPool;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  queries: Pick<QueryService, "queryDataset"> | undefined;
  /** The project's actions, where the reads behind `options_from` are found. */
  actions?: readonly CatalogAction[];
  /** The person's newest kept answer of a read (action-choices.ts). */
  answered?: (
    principal: Principal,
    requestId: string,
    read: CatalogAction,
    entityKey: string | null,
  ) => Promise<ReadAnswer | null>;
  /** What a row's digest is keyed with (rowDigestKey). Without it, this process's own. */
  digestKey?: Buffer | undefined;
}) {
  /** The address a sign-in verified. Another could be anyone's. */
  async function emailOf(principal: Principal): Promise<string | null> {
    if (principal.kind !== "person") return null;
    const { rows } = await pool.query<{ email: string }>(
      'select email from "user" where id=$1 and email_verified_at_sign_in',
      [principal.id],
    );
    return rows[0]?.email ?? null;
  }

  /** The columns of the row the action's policy reads; null where no one row is there. */
  async function columnsOf(
    principal: Principal,
    requestId: string,
    action: CatalogAction,
    type: CatalogRecordType | undefined,
    dataset: string | undefined,
    keyDimension: string | null,
    body: Asked,
    columns: readonly string[],
  ): Promise<Record<string, AttributeValue> | null> {
    if (columns.length === 0) return {};
    let key = body.entity_key;
    if (key === undefined && body.record_id !== undefined) {
      const { rows } = await pool.query<{ entity_key: string | null }>(
        "select entity_key from record where type=$1 and id=$2",
        [type?.name, body.record_id],
      );
      key = rows[0]?.entity_key ?? undefined;
    }
    if (
      queries === undefined ||
      dataset === undefined ||
      keyDimension === null ||
      key === undefined
    )
      return null;
    const named = key;
    return readForKey(pool, keyDimension, named, () =>
      readActionRow(
        queries,
        principal,
        requestId,
        dataset,
        keyDimension,
        named,
        columns,
      ),
    );
  }

  /**
   * The key's dimension, where this person may start the action from this row;
   * `false` where the row is not theirs to see, or is not there.
   */
  async function rowSeen(
    principal: Principal,
    action: CatalogAction,
    type: CatalogRecordType | undefined,
    datasets: readonly string[],
    body: Asked,
  ): Promise<{ keyDimension: string | null } | false> {
    const { target } = action;
    const sends = !("records" in target);
    // A create has no row to check, and an action about nothing has no dataset.
    if (
      sends &&
      (action.starts_from === "nothing" || action.entity === undefined)
    )
      return { keyDimension: null };
    try {
      const keyDimension = sends
        ? await actionKeyDimension(pool, action.entity ?? "")
        : (type?.key ?? null);
      const visible = await actionRowVisible(
        pool,
        catalog,
        queries,
        principal,
        datasets,
        keyDimension,
        type,
        body,
        !sends && target.explanation !== undefined,
      );
      if (visible === null) throw new RowRulesUnpublished();
      return visible && { keyDimension };
    } catch (cause) {
      if (!refuses(cause)) throw new Undecided("row", cause);
      return false;
    }
  }

  /** The row as this person sees it, and its key's dimension; null where they see none. */
  async function rowOf(
    { principal, requestId, action, type }: Request,
    datasets: readonly string[],
    body: Asked,
    columns: readonly string[],
  ) {
    const seen = await rowSeen(principal, action, type, datasets, body);
    if (seen === false) return null;
    try {
      const row = await columnsOf(
        principal,
        requestId,
        action,
        type,
        datasets[0],
        seen.keyDimension,
        body,
        columns,
      );
      return row && { ...seen, row };
    } catch (cause) {
      if (!refuses(cause)) throw new Undecided("submit", cause);
      return null;
    }
  }

  /** Every dataset the action is about, by this target. */
  const datasetsOf =
    ({ action, type }: Press, target: Target) =>
    async () => {
      const found = [];
      for (const name of await recordDatasets(
        pool,
        type ?? { name: action.name, entity: action.entity },
        target,
      ))
        found.push({ name, attr: await catalog.attributes(name) });
      return found;
    };

  const rests = createActionRests({ pool, authorizer, catalog, actions });

  /**
   * Leaves it undecided where the published row rules of an entity's datasets are not this
   * api's own: a row that is not found may be theirs then, and a send that waits is asked
   * about again.
   */
  async function rowRulesKnown(
    action: CatalogAction,
    entity: string | undefined,
  ) {
    try {
      const datasets = await rests.datasetsOf(action, entity);
      if (!(await rowRulesPublished(pool, catalog, datasets)))
        throw new RowRulesUnpublished();
    } catch (cause) {
      throw new Undecided("row", cause);
    }
  }

  /**
   * The refusal of a choice that is not in the person's own newest answer of the
   * read, or null. Where they have none it is refused alike. It holds no value.
   */
  async function unfetched(
    { principal, requestId, action, left }: Request,
    fields: Readonly<Record<string, unknown>>,
    entityKey: string | null,
  ): Promise<ServiceError | null> {
    if (left === true) return null;
    for (const field of action.fields) {
      const value = fields[field.name];
      const from = field.options_from;
      if (from === undefined || value === undefined || value === null) continue;
      // An optional list with nothing picked asks nothing of the answer.
      if (Array.isArray(value) && value.length === 0) continue;
      const read = rests.readOf(from.action);
      let choices: string[] = [];
      if (read !== undefined)
        try {
          if (answered === undefined)
            throw new Error("Kept answers are unavailable");
          const answer = await answered(
            principal,
            requestId,
            read,
            read.entity === undefined ? null : entityKey,
          );
          choices = answer === null ? [] : choicesIn(from, read, answer);
        } catch (cause) {
          if (!refuses(cause)) throw new Undecided("row", cause);
          // An answer about a row reads as gone also while its rules are unknown.
          await rowRulesKnown(read, read.entity);
        }
      // Of a list, each choice; its own shape and count are the field's limits.
      const picked: unknown[] =
        field.type === "list" && Array.isArray(value) ? value : [value];
      if (
        !picked.every(
          (each) => typeof each === "string" && choices.includes(each),
        )
      )
        return new ServiceError(
          409,
          "actions.choice_not_fetched",
          `${field.name}: not one of the choices you were given. Open the form again.`,
          undefined,
          {
            field: field.name,
            rule: `a choice of your own answer of ${from.action} from the last 24 hours`,
            suggestion: "Open the form again, and pick from the list.",
          },
        );
    }
    return null;
  }

  /**
   * The refusal of a picked row that is not there for this person, or null. It is
   * read as them, through the query service, so their row rules and masks hold. A
   * row that is missing, one they may not see and a masked key answer in the same
   * words, and no refusal holds the key.
   */
  async function unpicked(
    { principal, requestId, action }: Request,
    fields: Readonly<Record<string, unknown>>,
  ): Promise<ServiceError | null> {
    for (const field of action.fields) {
      const value = fields[field.name];
      if (field.of === undefined || value === undefined || value === null)
        continue;
      const { of } = field;
      let seen =
        typeof value === "string" && value !== "" && value.length <= 1024;
      if (seen) {
        await rowRulesKnown(action, of);
        try {
          if (queries === undefined)
            throw new Error("Row lookup is unavailable");
          const datasets = await rests.datasetsOf(action, of);
          seen = datasets.length > 0;
          for (const dataset of datasets) {
            const key = value as string;
            const row = await readForKey(pool, of, key, () =>
              readActionRow(
                queries,
                principal,
                requestId,
                dataset,
                of,
                key,
                [],
              ),
            );
            seen &&= row !== null;
            if (!seen) break;
          }
        } catch (cause) {
          if (!refuses(cause)) throw new Undecided("row", cause);
          seen = false;
        }
        // Asked again, so rules that changed during the read count.
        if (!seen) await rowRulesKnown(action, of);
      }
      if (!seen)
        return new ServiceError(
          403,
          "actions.row_unknown",
          `${field.name}: there is no such row for you to pick.`,
          undefined,
          {
            field: field.name,
            rule: `the key of a row of ${of} that you may see`,
            suggestion: "Pick a row from the list the form searches.",
          },
        );
    }
    return null;
  }

  /**
   * The refusal of a key that may not leave, or null: the row's own key where it goes to
   * an app, and the key of each row picked in a field, wherever it goes. Nobody can tell
   * here whether a press took a key from a table, so this holds for every press: each tag
   * the column carries now stands under `unmask`, and the person sees it in the clear. It
   * is asked of the column and never of the key, so it says nothing of whether there is
   * such a row. A record keeps its values here, so a key in one leaves for nobody.
   */
  async function keyHeld(
    principal: Principal,
    action: CatalogAction,
    /** What was typed; without it no picked row is asked about. */
    fields: Readonly<Record<string, unknown>> = {},
  ): Promise<ServiceError | null> {
    const { target, entity } = action;
    if ("records" in target) return null;
    const inApp = "app" in target;
    const unmask = inApp ? target.unmask : action.unmask;
    const keys = [
      ...(inApp && entity !== undefined
        ? [{ field: "entity_key", by: entity, said: "The key of this row" }]
        : []),
      ...action.fields.flatMap(({ name, of }) =>
        of === undefined || fields[name] === undefined || fields[name] === null
          ? []
          : [{ field: name, by: of, said: `The key picked in ${name}` }],
      ),
    ];
    for (const { field, by, said } of keys) {
      const may = await keysMayLeave({ pool, authorizer }, principal, {
        by,
        unmask,
      }).catch((cause: unknown) => {
        throw cause instanceof ServiceError ? cause : unavailable(cause);
      });
      if (may) continue;
      return new ServiceError(
        403,
        "actions.key_held",
        `${said} may not be sent ${inApp ? `to ${target.label}` : `by ${action.label}`} for you.`,
        undefined,
        {
          field,
          value: by,
          rule: "a key with a policy tag leaves only where unmask names the tag, for a person who may see it",
          suggestion: inApp
            ? "Open the app and act there, or ask whoever manages access whether you may see this column."
            : "Ask someone who may see this column to do it, or ask whoever manages access whether you may.",
        },
      );
    }
    return null;
  }

  /** The columns that may not leave with a send of this action, for this person. */
  const rowHeld = async (
    { label }: CatalogAction,
    columns: readonly string[],
  ) =>
    new ServiceError(
      403,
      "actions.row_held",
      `${columns.join(", ")} may not be sent by ${label} for you.`,
      undefined,
      {
        field: "from_row",
        value: columns.join(", "),
        columns: await inWords(columns),
        rule: "a column with a policy tag leaves only where unmask names the tag, for a person who sees it in the clear",
        suggestion:
          "Ask someone who may see this column to do it, or ask whoever manages access whether you may.",
      },
    );

  /**
   * The refusal of a column under `from_row` that may not leave, or null. Each tag it
   * carries now, which a run may have added since the build, stands under `unmask`, and
   * the person sees it in the clear. It is asked of the columns and never of the row.
   */
  async function columnsHeld(
    principal: Principal,
    action: CatalogAction,
  ): Promise<ServiceError | null> {
    if (action.from_row === undefined) return null;
    const held = await columnsStaying(
      { pool, authorizer },
      principal,
      action.from_row,
      action.unmask,
    ).catch((cause: unknown) => {
      throw cause instanceof ServiceError ? cause : unavailable(cause);
    });
    return held.length === 0 ? null : rowHeld(action, held);
  }

  /** What the catalog says of these columns for people: a name, and a number's format. */
  async function described(columns: readonly string[]) {
    const { rows } = await pool.query<{
      id: string;
      label: string;
      format: string | null;
    }>(
      "select id,label,case when attrs->>'type'='number' then attrs->>'format' end as format from catalog_node where kind='dimension' and id=any($1::text[])",
      [columns.map((name) => `dimension:${name}`)],
    );
    const found = new Map(rows.map(({ id, ...each }) => [id, each]));
    return (name: string) => {
      const { label, format } = found.get(`dimension:${name}`) ?? {};
      return { ...(label && { label }), ...(format && { format }) };
    };
  }

  async function labelled(columns: ShownColumn[]): Promise<ShownColumn[]> {
    const of = await described(columns.map(({ name }) => name));
    return columns.map(({ name, ...rest }) => ({ name, ...of(name), ...rest }));
  }

  /** The columns a refusal names, for a screen. A name less never undoes the refusal. */
  async function inWords(columns: readonly string[]) {
    const of = await described(columns).catch(() => () => ({}));
    return columns.map((name) => {
      const { label }: { label?: string } = of(name);
      return { name, ...(label !== undefined && { label }) };
    });
  }

  /** A value the send could not be kept with: every press of it would fail. */
  const rowUnsendable = async (
    { label }: CatalogAction,
    columns: readonly string[],
  ) =>
    new ServiceError(
      409,
      "actions.row_unsendable",
      `${columns.join(", ")} of this row holds a NUL character, which cannot be sent, so ${label} sends nothing of it.`,
      undefined,
      {
        field: "from_row",
        value: columns.join(", "),
        columns: await inWords(columns),
        rule: "a value under from_row holds no NUL character",
        suggestion:
          "Correct the value where it comes from, or ask whoever maintains the action to leave the column out of from_row.",
      },
    );

  return {
    keyHeld,
    columnsHeld,

    /**
     * The columns the action's policy decided on, as this person was read them, with the
     * catalog's words: what stands behind the decision, for whoever answers a request.
     */
    async decidedOn(
      action: CatalogAction,
      row: Readonly<Record<string, AttributeValue>>,
    ): Promise<ShownColumn[]> {
      const found = (action.decide_on?.row ?? []).flatMap((name) => {
        const value = row[name.slice(name.indexOf(".") + 1)];
        return typeof value === "string" ||
          typeof value === "boolean" ||
          typeof value === "number"
          ? [
              {
                name,
                value: typeof value === "number" ? String(value) : value,
                type: typeof value === "number" ? "number" : null,
              },
            ]
          : [];
      });
      if (found.length === 0) return [];
      return labelled(found).catch((cause: unknown) => {
        throw unavailable(cause);
      });
    },

    /**
     * The row as the person is shown it before a press: its name, and what the action
     * would give its handler of it, read now through their own governed query. Undefined
     * where nothing names the row and nothing leaves. It throws a refusal for a column
     * that may not leave, and answers a row they do not see as a missing one. A key that
     * no row has is shown as one that is not in our data yet, where nothing is decided
     * on the row or sent of it and no row rule could be what hides it.
     */
    async rowShown(
      { principal, requestId, action, type }: Request,
      datasets: readonly string[],
      key: string | undefined,
      /** What a send of the action is bound to, so that the digest is too. */
      binding: string,
    ): Promise<ShownRow | undefined> {
      const { from_row: columns } = action;
      const naming =
        key === undefined ? undefined : namedIn(datasets, action.entity_label);
      if (columns === undefined && naming === undefined) return undefined;
      const held = await columnsHeld(principal, action);
      if (held !== null) throw held;
      const dataset = naming?.dataset ?? datasets[0];
      const read_at = new Date().toISOString();
      let found: Exclude<
        Awaited<ReturnType<typeof readShownRow>>,
        typeof NO_ROW
      > = null;
      let shown: ShownColumn[] = [];
      try {
        const keyDimension =
          "records" in action.target
            ? (type?.key ?? null)
            : await actionKeyDimension(pool, action.entity ?? "");
        // No column finds the row, so nothing can be read of it, its name included.
        if (keyDimension === null && columns === undefined) return undefined;
        if (
          queries !== undefined &&
          dataset !== undefined &&
          keyDimension !== null &&
          key !== undefined
        ) {
          const read = await readForKey(pool, keyDimension, key, () =>
            readShownRow(
              queries,
              principal,
              requestId,
              { dataset, keyDimension, key },
              columns ?? [],
              naming?.label,
            ),
          );
          if (read !== NO_ROW) found = read;
          else if (
            naming !== undefined &&
            columns === undefined &&
            columnsRead(action).length === 0
          ) {
            // Asked after the read, so a rule that arrived meanwhile counts.
            const open = await withoutRowRules(pool, catalog, datasets);
            if (open === null) throw new RowRulesUnpublished();
            if (open)
              found = {
                columns: [],
                name: {
                  dimension: naming.label,
                  text: null,
                  hidden: false,
                  not_in_data: true,
                },
              };
          }
        }
        if (found !== null && !("held" in found) && found.columns.length > 0)
          shown = await labelled(found.columns);
        // Beside a name, what the key is: its own column's label, which the person
        // already reads the row by. Not in the digest: the row is the same row.
        if (
          found !== null &&
          !("held" in found) &&
          found.name?.text != null &&
          keyDimension !== null
        ) {
          const { label }: { label?: string } = (
            await described([keyDimension])
          )(keyDimension);
          if (label !== undefined)
            found = { ...found, name: { ...found.name, key_label: label } };
        }
      } catch (cause) {
        if (!refuses(cause)) throw new Undecided("row", cause);
      }
      if (found === null || key === undefined)
        throw notFound("action_not_found");
      if ("held" in found) throw await rowHeld(action, found.held);
      // Postgres holds no NUL in jsonb, so the send would fail at every press.
      const unsendable = found.columns.flatMap(({ name, value }) =>
        typeof value === "string" && value.includes("\0") ? [name] : [],
      );
      if (unsendable.length > 0) throw await rowUnsendable(action, unsendable);
      if (rowTooLarge(found))
        throw new ServiceError(
          409,
          "actions.row_too_large",
          `The values ${action.label} sends of this row are too large.`,
          undefined,
          {
            field: "from_row",
            rule: "the columns under from_row hold at most 30,000 bytes together",
            suggestion:
              "Ask whoever maintains the action to list fewer or shorter columns under from_row.",
          },
        );
      return {
        read_at,
        digest: rowDigest(
          digestKey,
          action.name,
          binding,
          key,
          shown,
          found.name,
        ),
        ...(found.name && { name: found.name }),
        columns: shown,
      };
    },

    /** May this person use the action at all, and query what it is about? */
    mayRun: (press: Press, target: Target) =>
      mayRun(
        press,
        {
          datasets: datasetsOf(press, target),
          also: () => rests.mayUse(press.principal, press.action),
        },
        authorizer,
      ),

    /** Who, what they typed and which row, in that order. It counts nothing. */
    async admit<Typed extends Asked, Stop = never>(
      request: Request,
      target: Target,
      body: Pick<Sources<Typed, Stop>, "typed" | "ready">,
    ): Promise<{
      made: Admission<Typed, Stop>;
      /** The dimension of the row's key, for a send to be bound to. */
      keyDimension: string | null;
    }> {
      let keyDimension: string | null = null;
      const made = await admit<Typed, Stop>(
        request,
        {
          ...body,
          datasets: datasetsOf(request, target),
          also: () => rests.mayUse(request.principal, request.action),
          picked: async (typed) =>
            (await unpicked(request, typed.fields ?? {})) ??
            (await unfetched(
              request,
              typed.fields ?? {},
              ("entity_key" in typed &&
                typeof typed.entity_key === "string" &&
                typed.entity_key) ||
                null,
            )),
          email: () => emailOf(request.principal),
          row: async (columns, typed, datasets) => {
            const found = await rowOf(request, datasets, typed, columns);
            if (found === null) return null;
            ({ keyDimension } = found);
            return found.row;
          },
        },
        authorizer,
      );
      return { made, keyDimension };
    },

    /** Its own policy, with these values on this row. */
    submit: (
      admitted: Admitted<Asked>,
      /** Reads the action's totals with this press in them. */
      countTotals: (() => Promise<CountedTotals>) | undefined,
    ) => submit(admitted, countTotals, authorizer),

    /**
     * What they may do with it, before anything is typed: `submit` with the
     * fields left open, and the row too until one is named. A help and never the
     * decision. Null where the row answers as one that is not there.
     */
    async mayAtMost(
      request: Request,
      datasets: readonly string[],
      target: Pick<Asked, "entity_key">,
    ): Promise<{
      answer: ActionLimits;
      /** The same in parts, for a sentence about somebody else. */
      said: SaidLimits;
      submitted?: Submitted;
    } | null> {
      const { principal, action, type } = request;
      const named = target.entity_key !== undefined;
      const columns = columnsRead(action);
      const found = named
        ? await rowOf(request, datasets, target, columns)
        : { row: {} };
      if (found === null) return null;
      const { row } = found;
      const { policy } = action;
      if (policy === undefined)
        return limitsReading(
          action,
          heldWithin(
            principal,
            action,
            authorizer.sharedReadsMore === true ? UNREAD : NO_LIMIT,
          ),
          null,
          named,
        );
      try {
        const question = await questionOf(request, policy, target, row, () =>
          emailOf(principal),
        );
        // An empty column and a masked one look the same, and a rule about
        // either says no. So nothing is said of a row that misses one, nor of
        // one whose unit is no text: a press on it is refused.
        const units = unitsOf(action, row);
        const known = new Set(Object.keys(question.resource.attr.row ?? {}));
        const whole =
          named &&
          units !== null &&
          columns.every((each) => known.has(each.split(".")[1] ?? ""));
        const reading = heldWithin(
          principal,
          action,
          await limitsOf(authorizer, action, question, {
            rowKnown: whole,
            rowMissing: named && !whole,
          }),
        );
        // Last, so nobody learns of a sum who may not learn of the action. Where
        // no row is named, a fixed unit is known and one from the row is not.
        const counted = whole ? units : null;
        const left = await leftInTotals(
          pool,
          principal,
          action,
          // Without its row nobody knows yet whether they could press at all.
          capsOf(
            action,
            reading,
            counted,
            named || !startsFromRow(action, type),
          ),
        );
        return {
          ...limitsReading(action, reading, counted, named, left),
          submitted: submittedOf(action, policy),
        };
      } catch (cause) {
        throw new Undecided("submit", cause);
      }
    },
  };
}
export type ActionDecision = ReturnType<typeof createActionDecision>;

/**
 * Why a write ended without an answer, for the audit. A failure Postgres itself
 * reports was rolled back. Where the connection broke, the write may be there, and
 * the row must not say that it is not.
 */
export const unfinished = (cause: unknown): string =>
  z.object({ severity: z.literal("ERROR") }).safeParse(cause).success
    ? "unavailable"
    : "outcome_unknown";

/** The name of an error, for a log line: its text could hold a value. */
export const errorName = (error: unknown): string => {
  const cause = error instanceof Undecided ? error.cause : error;
  const code = z.object({ code: z.string() }).safeParse(cause).data?.code;
  return (
    (cause instanceof Error ? cause.name : typeof cause) +
    (code === undefined ? "" : ` ${code}`)
  );
};
