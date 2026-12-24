/* What an action is asked with, in the words the panel and the shell's dialog share. */
import { spelled } from "../../../reports/unseen";
import { sentence } from "../../../shell/text";
import { figure } from "./action-limits";
import type { Action } from "./data";

type Field = Pick<Action["fields"][number], "name" | "type">;

/** One value of a field, as text on one side of a row. */
function saidValue(
  value: unknown,
  type: Field["type"] | undefined,
  unit: string | null | undefined,
): string {
  if (typeof value === "number") return figure(value, unit);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value === "") return "(empty)";
  if (typeof value !== "string") return spelled(JSON.stringify(value), true);
  // Marks that draw nothing or turn the text around are written out.
  return spelled(type === "choice" ? sentence(value) : value, true);
}

/** Each value that is typed or asked with: the field in words, the value, the exact name. */
export const fieldRows = (
  values: Readonly<Record<string, unknown>>,
  fields: readonly Field[],
  unitOf: (name: string) => string | null | undefined,
  /** What a record that is edited holds now: a value that differs is said with it. */
  held?: Readonly<Record<string, unknown>>,
) =>
  Object.entries(values).map(([name, value]) => {
    const type = fields.find((field) => field.name === name)?.type;
    const said = saidValue(value, type, unitOf(name));
    const was =
      held === undefined
        ? said
        : held[name] == null
          ? "empty"
          : saidValue(held[name], type, unitOf(name));
    return [
      spelled(sentence(name)),
      was === said ? said : `${was} to ${said}`,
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
