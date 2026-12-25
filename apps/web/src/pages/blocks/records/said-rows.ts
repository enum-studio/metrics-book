/* What an action is asked with, in the words the panel and the shell's dialog share. */
import { spelled } from "../../../reports/unseen";
import { calendarDate } from "../../../shell/dates";
import { sentence } from "../../../shell/text";
import { figure } from "./action-limits";
import type { Action } from "./data";
import { labelOfPick, type PickedLabels } from "./pick-list";

type Field = Pick<Action["fields"][number], "name" | "type"> &
  Partial<Pick<Action["fields"][number], "options">>;

/**
 * One choice, on one line. One the action's file declares is said in words. Any other is
 * the service's or a row's own: it stands as it is, after what it was called when picked.
 */
function saidChoice(
  value: string,
  field: Field | undefined,
  labels: PickedLabels | undefined,
): string {
  if (field?.options?.includes(value) === true) return spelled(sentence(value));
  const label = labelOfPick(labels, field?.name ?? "", value);
  return label === undefined || label === value
    ? spelled(value)
    : `${spelled(label)} (${spelled(value)})`;
}

/**
 * A real day, as 2026-02-30 is none: a clock would read that as 2 March. A year
 * before 1000 is none either: 0026 would read as 26.
 */
const isDay = (value: string) =>
  /^[1-9]\d{3}-\d{2}-\d{2}$/u.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;

/** One value of a field, as text on one side of a row. */
export function saidValue(
  value: unknown,
  field: Field | undefined,
  unit: string | null | undefined,
  labels?: PickedLabels,
): string {
  if (typeof value === "number") return figure(value, unit);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value === "") return "(empty)";
  // A line for each choice, so one with a comma in it never reads as two.
  if (Array.isArray(value) && value.every((each) => typeof each === "string"))
    return value.map((each) => saidChoice(each, field, labels)).join("\n");
  if (typeof value !== "string") return spelled(JSON.stringify(value), true);
  if (field?.type === "choice" || field?.type === "row")
    return saidChoice(value, field, labels);
  if (field?.type === "date" && isDay(value)) return calendarDate(value);
  // Marks that draw nothing or turn the text around are written out.
  return spelled(value, true);
}

/** Each value that is typed or asked with: the field in words, the value, the exact name. */
export const fieldRows = (
  values: Readonly<Record<string, unknown>>,
  fields: readonly Field[],
  unitOf: (name: string) => string | null | undefined,
  /** What a record that is edited holds now: a value that differs is said with it. */
  held?: Readonly<Record<string, unknown>>,
  /** What the picked values were called in the form they were picked in. */
  labels?: PickedLabels,
) =>
  Object.entries(values).map(([name, value]) => {
    const field = fields.find((each) => each.name === name);
    const said = saidValue(value, field, unitOf(name), labels);
    const before = held?.[name];
    // In a change, a side with nothing in it is said in one word.
    const was =
      held === undefined
        ? said
        : before == null || before === ""
          ? "empty"
          : saidValue(before, field, unitOf(name));
    const now = held !== undefined && value === "" ? "empty" : said;
    return [
      spelled(sentence(name)),
      was === now ? said : `${was} to ${now}`,
      spelled(name),
    ] as const;
  });

/** The services an action goes to, by the labels of the connections or the app. */
export function servicesOf({
  target,
  services,
}: Partial<Pick<Action, "target" | "services">>) {
  if (target === undefined) return "";
  return new Intl.ListFormat("en-GB").format(
    ("connections" in target
      ? target.connections
      : "connection" in target
        ? [target.connection]
        : "app" in target
          ? [target.app]
          : []
    ).map((name) => services?.[name] ?? sentence(name)),
  );
}
