import { ApiError } from "../../../api/client";
import { Select } from "../../../shell/page";
import { sentence } from "../../../shell/text";
import type { Action } from "./data";
import { isLongText, LongText, ShortText } from "./long-text";

type Field = Action["fields"][number];

/** A field's current value for its input: text, a number when numbers count, else empty. */
function textOf(value: unknown, numbers: boolean): string {
  if (typeof value === "string") return value;
  if (numbers && typeof value === "number") return String(value);
  return "";
}

/** What a submitted form says for each field an action declares; a field left empty is left out. */
export function fieldValues(
  fields: readonly Field[],
  data: FormData,
): Record<string, string | number | boolean> {
  const values: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    const value = data.get(field.name);
    if (field.type === "bool") values[field.name] = data.has(field.name);
    else if (typeof value === "string" && value !== "")
      values[field.name] =
        field.type === "number"
          ? Number(value)
          : // A form may send a text box's line breaks as two characters.
            value.replaceAll("\r\n", "\n");
  }
  return values;
}

/**
 * One input for a field an action declares, as the declaration types it, with
 * the api's refusal of that field under it. The database still decides what is
 * valid: these attributes only save a round trip.
 */
export function ActionField({
  field,
  current,
  error,
  multiline = false,
}: {
  field: Field;
  /** The value the record holds now, when it is being edited. */
  current?: unknown;
  error: Error | null;
  /** Draws a box of several lines even where the field's limit is short. */
  multiline?: boolean;
}) {
  const refused =
    error instanceof ApiError && error.detail?.field === field.name ? (
      <span role="alert" className="text-worse">
        {error.message} {error.detail.suggestion}
      </span>
    ) : null;
  if (field.type === "text" && (multiline || isLongText(field)))
    return (
      <LongText field={field} defaultValue={textOf(current, false)}>
        {refused}
      </LongText>
    );
  return (
    <label className="flex flex-col gap-1">
      <span>{sentence(field.name)}</span>
      {field.type === "choice" ? (
        <Select
          name={field.name}
          required={field.required}
          defaultValue={textOf(current, false)}
        >
          <option value="">Choose</option>
          {field.options?.map((option) => (
            <option key={option} value={option}>
              {sentence(option)}
            </option>
          ))}
        </Select>
      ) : field.type === "text" ? (
        <ShortText field={field} defaultValue={textOf(current, true)} />
      ) : (
        <input
          className="field"
          name={field.name}
          defaultChecked={field.type === "bool" ? current === true : undefined}
          defaultValue={
            field.type === "bool" ? undefined : textOf(current, true)
          }
          type={
            field.type === "bool"
              ? "checkbox"
              : field.type === "person"
                ? "text"
                : field.type
          }
          required={field.type === "bool" ? undefined : field.required}
          min={field.type === "number" ? field.min : undefined}
          max={field.type === "number" ? field.max : undefined}
          step={field.type === "number" ? "any" : undefined}
        />
      )}
      {field.type === "person" && (
        <small className="text-ink-secondary">
          Use the person's sign-in ID.
        </small>
      )}
      {refused}
    </label>
  );
}
