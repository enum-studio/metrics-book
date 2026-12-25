import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import type { CatalogAction } from "../access/page-catalog.js";
import { doorOf } from "../access/action-question.js";
import type { Principal } from "../access/principal.js";
import { appOfClient, CLI_CLIENT_ID } from "../auth/client-ids.js";
import { shownRow } from "./action-row-shown.js";
import type { PressFacts } from "./actions.js";

/*
 * What a person is shown of a change their assistant asked for, and the digest that ties
 * their answer to it (assistant-requests.ts). The words of the heading are the project's.
 * What the assistant typed stands apart, as its own.
 */

const column = shownRow.shape.columns.element;
export type SeenColumn = z.infer<typeof column>;
const json = z.json();
const narrow = z.record(z.string(), z.string()).default({});
/** One period of a metric that a change is about, and what it comes to there. */
const period = z.object({
  metric: z.string(),
  from: z.string(),
  to: z.string(),
  grain: z.string().nullable(),
  narrow,
  /**
   * `set` puts a target there, `hide` takes away one at another grain, and `attach`
   * writes a record there that holds no target.
   */
  change: z.enum(["set", "hide", "attach"]),
  old: z.string().nullable(),
  new: z.string().nullable(),
  /** The period is closed, and the change fills it. */
  backfill: z.boolean(),
});
type Period = z.infer<typeof period>;
/** What a stored record is attached to, as the person may read it now. */
export const attached = z.object({
  key: z.string().nullable().default(null),
  metric: z.string().nullable().default(null),
  from: z.string().nullable().default(null),
  to: z.string().nullable().default(null),
  attach_grain: z.string().nullable().default(null),
  narrow,
});

/** All of it that may be another one a moment later. */
export const seen = z.object({
  /** The action as the project's files have it, and what it goes to. */
  definition: z.string(),
  name: shownRow.shape.name.unwrap().nullable(),
  /** What leaves of the row, then what the action's policy decided on. */
  columns: z.array(column),
  /** Of those, the ones that go to the service with it. */
  leaving: z.array(z.string()),
  /** What each number counts, by field. */
  units: z.record(z.string(), z.string()),
  /** The press is confirmed as a delete is: it says so, or may call one. */
  deletes: z.boolean(),
  /** The record it changes, as it is now, and the version the change makes. */
  record: z
    .object({
      id: z.string().nullable(),
      version: z.number(),
      held: z.record(z.string(), json),
      /** Null for a record that is not there yet. */
      about: attached
        .extend({ name: shownRow.shape.name.unwrap().nullable() })
        .nullable(),
    })
    .nullable(),
  /** Each period it is about, one for a single record on a metric. */
  periods: z.array(period),
  /** What the project calls the dimensions that narrow them, by metric and key. */
  dimensions: z.record(z.string(), z.string()),
});
export type Seen = z.infer<typeof seen>;
/** Where `dimensions` holds the word for a key that narrows something on this metric. */
export const dimensionOf = (metric: string | null, key: string) =>
  `${metric ?? ""} ${key}`;

export const definitionOf = ({
  action,
  binding,
}: Pick<PressFacts, "action" | "binding">) =>
  createHash("sha256")
    .update(JSON.stringify([action, binding]))
    .digest("hex");

const target = z.object({
  attach_metric: z.string(),
  attach_from: z.string(),
  attach_to: z.string().optional(),
  attach_grain: z.string().optional(),
  narrow,
});
const changed = target.extend({
  old: z.string().nullable(),
  new: z.string(),
  backfill: z.boolean().default(false),
});
const wrote = z.object({ id: z.string(), version: z.number() });
const batch = z.object({
  changes: z.array(changed),
  replaced: z.array(target.extend({ value: z.string() })),
});
const at = (
  each: z.infer<typeof target>,
  comes: Pick<Period, "change" | "old" | "new"> & { backfill?: boolean },
): Period => ({
  metric: each.attach_metric,
  from: each.attach_from,
  to: each.attach_to ?? each.attach_from,
  grain: each.attach_grain ?? null,
  narrow: each.narrow,
  backfill: false,
  ...comes,
});
const setTo = ({ backfill, ...each }: z.infer<typeof changed>): Period =>
  at(each, { change: "set", old: each.old, new: each.new, backfill });

/**
 * What a write to our records made, or would have made, of one record or of a batch. A
 * single one on a metric says its period as a batch does: from the write, else from what
 * was sent, where `value` is what a target is set to. In a record that is no target it is
 * a field as any other.
 */
export function writtenOf(
  written: unknown,
  sent: Readonly<Record<string, unknown>>,
  isTarget: boolean,
): {
  record: { id: string; version: number } | null;
  periods: Period[];
} {
  const many = batch.safeParse(written);
  if (many.success)
    return {
      record: null,
      periods: [
        ...many.data.changes.map(setTo),
        ...many.data.replaced.map((each) =>
          at(each, { change: "hide", old: each.value, new: null }),
        ),
      ],
    };
  const { id, version } = wrote.parse(
    z.object({ result: z.unknown() }).safeParse(written).data?.result ??
      written,
  );
  const one = changed.safeParse(written);
  const on = target.safeParse(sent);
  const value = isTarget
    ? z.object({ fields: z.object({ value: z.string() }) }).safeParse(sent).data
        ?.fields.value
    : undefined;
  return {
    record: { id, version },
    periods: one.success
      ? [setTo(one.data)]
      : on.success
        ? [
            at(on.data, {
              change: value === undefined ? "attach" : "set",
              old: null,
              new: value ?? null,
            }),
          ]
        : [],
  };
}

/** What was decided on, before anything is written: the same at the press as when shown. */
export function decidedPart({
  row,
  decidedOn,
  units,
  confirm,
  ...facts
}: PressFacts): Omit<Seen, "record" | "periods" | "dimensions"> {
  const leaving = row?.columns ?? [];
  const names = new Set(leaving.map(({ name }) => name));
  return {
    definition: definitionOf(facts),
    name: row?.name ?? null,
    columns: [...leaving, ...decidedOn.filter(({ name }) => !names.has(name))],
    leaving: [...names],
    units: { ...units },
    deletes: confirm !== undefined || facts.action.does === "delete",
  };
}

/** One spelling of a value whatever order its keys came in, so equal things are equal. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, each]) => each !== undefined)
      .sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0))
      .map(([key, each]) => [key, canonical(each)]),
  );
}
export const same = (one: unknown, other: unknown): boolean =>
  JSON.stringify(canonical(one)) === JSON.stringify(canonical(other));

/**
 * Names everything the page showed. It is keyed with the server's secret, so nobody can
 * work out one for something they were not shown.
 */
export const requestDigest = (secret: Buffer, shown: unknown): string =>
  createHmac("sha256", secret)
    .update(JSON.stringify(["assistant_request", canonical(shown)]))
    .digest("hex");

/** Who asked, as far as anybody vouches for the name. */
export const askedBy = z.object({
  /** The name to say, without marks that draw nothing or turn the text around. */
  name: z.string(),
  /** `assistant` for a client of its own, `cli` for `mb`, `app` for one access/apps.yml names. */
  kind: z.enum(["assistant", "cli", "app"]),
  /** The host that serves the client's registration, where one does. */
  host: z.string().nullable(),
  /** Nobody checked the name: the client chose it itself. */
  not_checked: z.boolean(),
});
export type AskedBy = z.infer<typeof askedBy>;

const MOST_OF_A_NAME = 64;
/** Control characters and marks that turn the text around are taken out. Lines stay. */
export const plain = (text: string): string =>
  text
    .replace(/\r\n?/gu, "\n")
    .replaceAll("\t", " ")
    .replace(/(?!\n)[\p{Cc}\p{Cf}\u2028\u2029]/gu, "");

export function askerOf(clientId: string, name: string | null): AskedBy {
  if (clientId === CLI_CLIENT_ID)
    return { name: "mb", kind: "cli", host: null, not_checked: false };
  const said = plain(name ?? clientId)
    .replaceAll("\n", " ")
    .trim()
    .slice(0, MOST_OF_A_NAME);
  const url = URL.canParse(clientId) ? new URL(clientId) : null;
  const host = url?.protocol === "https:" ? url.host : null;
  const app = appOfClient(clientId) !== null;
  return {
    name: said === "" ? "An assistant" : said,
    kind: app ? "app" : "assistant",
    host,
    not_checked: !app && host === null,
  };
}

/** The client behind a sign-in, as its connection was stored. */
export const clientOf = ({
  connection,
  client_id,
}: Pick<Principal, "connection" | "client_id">): string | null =>
  connection?.kind === "oauth" ? connection.id : client_id;

export const askingDoor = (
  principal: Principal,
): "assistant" | "cli" | "api" => {
  const door = doorOf(principal);
  return door === "browser" ? "api" : door;
};

/**
 * What the assistant sent, with each text it wrote made plain: what the person reads is
 * then exactly what goes. Any other value stands as it is, and is shown so.
 */
export function asWritten(
  { fields }: Pick<CatalogAction, "fields">,
  raw: unknown,
): unknown {
  if (typeof raw !== "object" || raw === null || !("fields" in raw)) return raw;
  const typed = raw.fields;
  if (typeof typed !== "object" || typed === null) return raw;
  const texts = new Set(
    fields.flatMap(({ name, type }) => (type === "text" ? [name] : [])),
  );
  return {
    ...raw,
    fields: Object.fromEntries(
      Object.entries(typed).map(([name, value]: [string, unknown]) => [
        name,
        texts.has(name) && typeof value === "string" ? plain(value) : value,
      ]),
    ),
  };
}

/** `purchase_order` is "purchase order". */
const words = (name: string) => name.replaceAll("_", " ");
/** What a record of ours is, in a word: the name of its type. */
export const recordWord = ({ target }: CatalogAction): string | null =>
  "records" in target ? words(target.records) : null;
/** What the row is, in a word: the app's object, or what the entity's column names. */
export function thingOf({ target, entity }: CatalogAction): string | null {
  if ("app" in target) return words(target.object);
  if (entity === undefined) return null;
  return words(
    entity.slice(entity.lastIndexOf(".") + 1).replace(/_(?:id|key)$/u, ""),
  );
}
/** The values that narrow it, each with what the project calls its dimension. */
export const narrowedBy = (
  metric: string | null,
  by: Readonly<Record<string, string>>,
  { dimensions }: Pick<Seen, "dimensions">,
) =>
  Object.entries(by).map(([key, value]) => ({
    dimension: key,
    label: dimensions[dimensionOf(metric, key)] ?? key,
    value,
  }));
const columnWords = ({ name, label }: Pick<SeenColumn, "name" | "label">) =>
  label ?? words(name.slice(name.indexOf(".") + 1));

/**
 * What is another one now than when the assistant asked, in the words of the page. The
 * action itself is said apart, since it has no value to show.
 */
export function changedSince(asked: Seen, now: Seen): string[] {
  const labels: string[] = [];
  const named = (each: string) => {
    if (!labels.includes(each)) labels.push(each);
  };
  if (!same(asked.name?.text, now.name?.text)) named("name");
  for (const each of now.columns) {
    const was = asked.columns.find(({ name }) => name === each.name);
    if (was === undefined || was.value !== each.value) named(columnWords(each));
  }
  for (const each of asked.columns)
    if (now.columns.every(({ name }) => name !== each.name))
      named(columnWords(each));
  for (const field of new Set([
    ...Object.keys(asked.units),
    ...Object.keys(now.units),
  ]))
    if (asked.units[field] !== now.units[field])
      named(`unit of ${words(field)}`);
  const held = asked.record?.held ?? {};
  const holds = now.record?.held ?? {};
  for (const field of new Set([...Object.keys(held), ...Object.keys(holds)]))
    if (!same(held[field], holds[field])) named(words(field));
  if (labels.length === 0 && asked.record?.version !== now.record?.version)
    named("record");
  if (!same(asked.periods, now.periods)) named("targets");
  return labels;
}

const viewField = z.object({
  name: z.string(),
  type: z.string(),
  options: z.array(z.string()).optional(),
  value: json,
  unit: z.string().nullable(),
  /** What stands there now, where our data or the record says it. */
  from: json.optional(),
});
const narrowedTo = z.array(
  z.object({
    /** The dimension, as the project's files name it. */
    dimension: z.string(),
    /** What the project calls it for people. */
    label: z.string(),
    value: z.string(),
  }),
);
export const requestStates = [
  "waiting",
  "approved",
  "declined",
  "expired",
  "gone",
  "not_allowed",
] as const;
export const requestView = z
  .object({
    id: z.string(),
    /**
     * `gone`: the person ended the connection. `not_allowed`: it can no longer be
     * approved, and nothing else is said of it.
     */
    state: z.enum(requestStates),
    asked_by: askedBy,
    asked_at: z.string(),
    expires_at: z.string(),
    answered_at: z.string().nullable(),
    /** The action's label and the key, null where the person may not be told them now. */
    label: z.string().nullable(),
    key: z.string().nullable(),
    /** What the person sees before they answer. Beside `waiting` alone. */
    shown: z
      .object({
        /** Send it back as `digest` to approve exactly this. */
        digest: z.string(),
        /**
         * What it changes to. A text the assistant wrote is in `texts`. A value of the
         * record that the change leaves out is emptied, and is null here.
         */
        fields: z.array(viewField),
        texts: z.array(
          z.object({
            name: z.string(),
            /** Empty where the change takes the text away. */
            text: z.string(),
            /** The text of the record that it takes the place of. */
            from: z.string().optional(),
          }),
        ),
        /** It deletes, or may, or it hides a record. */
        deletes: z.enum(["delete", "hide"]).nullable(),
        /** Where it goes, by the names a person knows. Empty for our own records. */
        goes_to: z.array(z.string()),
        /** Each period of a metric it is about. */
        periods: z.array(period.extend({ narrow: narrowedTo })),
        /** The metric a record is about. */
        metric: z.string().nullable(),
        /** The record it changes or hides, as it is now. Null for a new one. */
        record: z
          .object({
            /** What it is, such as `note`. */
            word: z.string(),
            /** What it is attached to: the key of a row, or a metric and its period. */
            key: z.string().nullable(),
            /** What that row is called, where the action's file says how to name it. */
            name: seen.shape.name,
            metric: z.string().nullable(),
            from: z.string().nullable(),
            to: z.string().nullable(),
            grain: z.string().nullable(),
            narrow: narrowedTo,
            /** What it holds, less the values that are in `fields` and `texts`. */
            fields: z.array(viewField.omit({ from: true })),
          })
          .nullable(),
        thing: z
          .object({
            /** What it is, such as `order`. */
            word: z.string(),
            name: seen.shape.name,
            columns: z.array(
              column.extend({
                /** What it was when the assistant asked, where it is another now. */
                was: column.shape.value.optional(),
                /** It goes to the service with the action. */
                leaves: z.boolean(),
              }),
            ),
          })
          .nullable(),
        /** What changed since the assistant asked, in words. */
        changed: z.array(z.string()),
        /** What the action does is another one now. */
        action_changed: z.boolean(),
      })
      .optional(),
    /** Why it cannot be approved as things are, in a sentence. It can be declined. */
    blocked: z.object({ code: z.string(), message: z.string() }).optional(),
    /** Its place in the app it goes to, where the person may open it. */
    open: z.object({ label: z.string(), link: z.string() }).nullable(),
    /** What became of what the person approved, as Sent says it. */
    sent: z
      .object({
        id: z.string().nullable(),
        status: z.enum([
          "pending",
          "sending",
          "waiting",
          "done",
          "failed",
          "unknown",
        ]),
        /** The action's own words for having done all of it. */
        done: z.string().nullable(),
        advice: z.string().nullable(),
        goes_to: z.array(z.string()),
      })
      .optional(),
  })
  .meta({ id: "AssistantRequest" });
export type RequestView = z.infer<typeof requestView>;

/** What the assistant that asked is told, and nothing else. */
export const requestOutcome = z
  .object({
    id: z.string(),
    state: z.enum(["waiting", "approved", "declined", "expired", "gone"]),
    expires_at: z.string(),
    /** Beside `waiting` alone. */
    link: z.string().optional(),
    /** How far the approved change came. */
    sent: z
      .enum(["pending", "sending", "waiting", "done", "failed", "unknown"])
      .optional(),
  })
  .meta({ id: "AssistantRequestOutcome" });
export type RequestOutcome = z.infer<typeof requestOutcome>;

export const requestAnswered = z.object({
  /** False where nothing was sent: `request` says how it stands now. */
  answered: z.boolean(),
  request: requestView,
});
export type RequestAnswered = z.infer<typeof requestAnswered>;

export const requestList = z.object({
  /** The first to run out first. */
  requests: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      key: z.string().nullable(),
      asked_by: askedBy,
      expires_at: z.string(),
      /** The app it goes to, else the services or our records. */
      in: z.object({ name: z.string(), label: z.string() }),
    }),
  ),
});
export type RequestList = z.infer<typeof requestList>;
