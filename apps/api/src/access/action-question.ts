import type { AttributeValue, Decision, Question } from "./authorize.js";
import { actionResource, type CatalogAction } from "./page-catalog.js";
import type { Principal } from "./principal.js";

/** The door a request came through, in the words a policy reads. */
export type Door = "browser" | "cli" | "assistant" | "api";

/**
 * `mb` calls the API as its own OAuth client, so its door is read off the
 * client. A send's audit row keeps both, and nothing more of the credential.
 */
export function doorOf(
  principal: Pick<Principal, "kind" | "via" | "client_id">,
): Door {
  if (principal.via === "browser") return "browser";
  if (principal.via === "mcp") return "assistant";
  return principal.via === "cli" ||
    (principal.kind === "person" &&
      principal.via === "api" &&
      principal.client_id === "mb-cli")
    ? "cli"
    : "api";
}

/** Who asks, beyond what every other question says of them. */
export type Asker = {
  /** A person's address, as their sign-in verified it. */
  email: string | null;
  via: Door;
  /** The door the request began at; an assistant's stays so when a person presses. */
  asked_via: Door;
};

/** A decimal number written as text, as a budget sends one. */
const DECIMAL = /^-?[0-9]+(\.[0-9]+)?$/u;

/** A typed value as a policy meets it. Undefined where the type is another. */
export function typedValue(
  type: CatalogAction["fields"][number]["type"],
  value: unknown,
): AttributeValue | undefined {
  if (type === "number") {
    const number =
      typeof value === "string" && DECIMAL.test(value) ? Number(value) : value;
    return typeof number === "number" && Number.isFinite(number)
      ? number
      : undefined;
  }
  if (type === "bool") return typeof value === "boolean" ? value : undefined;
  if (type === "list")
    return Array.isArray(value) &&
      value.every((each) => typeof each === "string")
      ? value
      : undefined;
  return typeof value === "string" ? value : undefined;
}

/** The columns that say what a field of the action counts, each once. */
const unitColumns = (action: CatalogAction): Set<string> =>
  new Set(
    action.fields.flatMap(({ unit }) =>
      typeof unit === "object" ? [unit.column] : [],
    ),
  );

/**
 * A row as the policy and the units read it. A column that is a unit stands
 * trimmed and in capitals, so " eur" and "EUR" are one currency to a rule, a
 * limit and a total. An empty one is missing.
 */
function rowAsRead(
  action: CatalogAction,
  row: Readonly<Record<string, AttributeValue>>,
): Record<string, AttributeValue> {
  const columns = unitColumns(action);
  return Object.fromEntries(
    Object.entries(row).flatMap(([name, value]) => {
      if (!columns.has(name) || typeof value !== "string")
        return [[name, value]];
      const unit = value.trim().toUpperCase();
      return unit === "" ? [] : [[name, unit]];
    }),
  );
}

/**
 * What each number the policy decides on counts, by field, and each that a total
 * sums: the unit the action says, or the one its row says, and never something
 * typed. Null where a column of units is empty, masked or no text, since a number
 * would then count nothing.
 */
export function unitsOf(
  action: CatalogAction,
  row: Readonly<Record<string, AttributeValue>>,
): Record<string, string> | null {
  const read = rowAsRead(action, row);
  const units: Record<string, string> = {};
  const summed = Object.values(action.totals ?? {}).flatMap((total) =>
    "sum" in total ? [total.sum] : [],
  );
  for (const field of action.fields) {
    if (field.unit === undefined) continue;
    const unit =
      typeof field.unit === "string" ? field.unit : read[field.unit.column];
    if (typeof unit !== "string") return null;
    if (
      action.decide_on?.fields?.includes(field.name) === true ||
      summed.includes(field.name)
    )
      units[field.name] = unit;
  }
  return units;
}

/**
 * The question an action's own policy answers before anything is queued or
 * written, and again before a send leaves. It reads no database and no network,
 * so a press, a release and a test ask the same thing.
 *
 * A value that was not typed, has another type, or that the person may not see
 * is left out. Cerbos evaluates strictly, so a rule about it refuses.
 */
export function submitQuestion(
  action: CatalogAction,
  policy: string,
  /** What this request does, which for a record only the request says. */
  does: "create" | "read" | "update" | "delete",
  principal: Pick<Principal, "id" | "kind" | "roles" | "attributes">,
  asker: Asker,
  typed: Readonly<Record<string, unknown>>,
  row: Readonly<Record<string, AttributeValue>>,
  /** Each running total with this press in it. One that is left out refuses. */
  counted: Readonly<Record<string, number>> = {},
): Question {
  // A caller without an address has none, whatever they were assigned.
  const assigned: Record<string, AttributeValue> = { ...principal.attributes };
  delete assigned.email;
  const fields: Record<string, AttributeValue> = {};
  for (const name of action.decide_on?.fields ?? []) {
    const declared = action.fields.find((field) => field.name === name);
    const value =
      declared !== undefined && Object.hasOwn(typed, name)
        ? typedValue(declared.type, typed[name])
        : undefined;
    if (value !== undefined) fields[name] = value;
  }
  const totals: Record<string, AttributeValue> = {};
  for (const name of action.decide_on?.totals ?? []) {
    const total = Object.hasOwn(counted, name) ? counted[name] : undefined;
    if (total !== undefined) totals[name] = total;
  }
  const { target } = action;
  const connection =
    "connection" in target
      ? target.connection
      : "connections" in target
        ? target.connections[0]
        : undefined;
  const resource = actionResource(action);
  return {
    principal: {
      id: principal.id,
      roles: [...principal.roles],
      attr: {
        ...assigned,
        principal_kind: principal.kind,
        // Last, so no assigned value of these names stands in for them.
        ...(principal.kind === "person" &&
          asker.email !== null && { email: asker.email }),
        via: asker.via,
        asked_via: asker.asked_via,
      },
    },
    resource: {
      ...resource,
      policyVersion: policy,
      attr: {
        ...resource.attr,
        does,
        ...(action.entity !== undefined && { entity: action.entity }),
        ...(connection !== undefined && { connection }),
        ...("app" in target && { app: target.app }),
        fields,
        row: rowAsRead(action, row),
        // An action without a total is asked about as before.
        ...(action.totals !== undefined && { totals }),
      },
    },
    action: "submit",
  };
}

/**
 * The same question before anything is typed: the fields stay open, and so does
 * the row until one is in hand (`Authorizer.plan`). What a write to a record
 * does is open too: only the request says whether it creates, changes or hides.
 */
export function openQuestion(question: Question, rowKnown: boolean): Question {
  const { row, ...known } = question.resource.attr;
  delete known.fields;
  delete known.totals;
  if (known.target_kind === "records") delete known.does;
  if (rowKnown && row !== undefined) known.row = row;
  return { ...question, resource: { ...question.resource, attr: known } };
}

/** The longest sentence a refusal passes on. */
const MAX_SENTENCE = 500;

/**
 * What the rules say about a refusal: each output that is a sentence, once.
 * `mb check` holds them to fixed text, so none carries a value.
 */
export function refusalSentence({ outputs }: Decision): string | null {
  const said = new Set(
    outputs.flatMap((each) => (isSentence(each) ? [each.trim()] : [])),
  );
  return said.size === 0 ? null : [...said].join(" ").slice(0, MAX_SENTENCE);
}
const isSentence = (output: unknown): output is string =>
  typeof output === "string" && output.trim() !== "";

/**
 * The rule of the policy that a refusal's sentence is of, by the name it has
 * there. Cerbos names a rule only where it said something.
 */
export function refusalRule({
  outputs,
  sources = [],
}: Decision): string | undefined {
  const source = sources[outputs.findIndex(isSentence)];
  return source?.slice(source.indexOf("#") + 1);
}
