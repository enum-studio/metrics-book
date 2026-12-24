import type { ReactNode } from "react";
import { ApiError } from "../../../api/client";
import { Select } from "../../../shell/page";
import { sentence } from "../../../shell/text";
import { ChoicesField } from "./choices-field";
import type { Action } from "./data";
import { isWord } from "./action-limits";
import { isLongText, LongText, ShortText } from "./long-text";
import { LIST_FROM, PickList } from "./pick-list";
import { RowField } from "./row-field";

type Field = Action["fields"][number];

/** A field's current value for its input: text, a number when numbers count, else empty. */
export function textOf(value: unknown, numbers: boolean): string {
  if (typeof value === "string") return value;
  if (numbers && typeof value === "number") return String(value);
  return "";
}

/** What a submitted form says for each field an action declares; a field left empty is left out. */
export function fieldValues(
  fields: readonly Field[],
  data: FormData,
): Record<string, string | number | boolean | string[]> {
  const values: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const value = data.get(field.name);
    if (field.type === "bool") values[field.name] = data.has(field.name);
    else if (field.type === "list") {
      const chosen = data
        .getAll(field.name)
        .filter((each) => typeof each === "string");
      if (chosen.length > 0) values[field.name] = chosen;
    } else if (typeof value === "string" && value !== "")
      values[field.name] =
        field.type === "number"
          ? Number(value)
          : field.type === "choice"
            ? value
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
  markOptional = false,
  number,
  entityKey = null,
}: {
  field: Field;
  /** The row the action is about, which a read behind `options_from` starts from. */
  entityKey?: string | null;
  /** The value the record holds now, when it is being edited. */
  current?: unknown;
  error: Error | null;
  /** Draws a box of several lines even where the field's limit is short. */
  multiline?: boolean;
  /** Says beside the label that the field may be left empty. */
  markOptional?: boolean;
  /** What a number field shows beyond its declaration. */
  number?: {
    /** The form asks for this and nothing else, so its figure is drawn large. */
    alone: boolean;
    /** Stands inside the field. */
    unit: string | null;
    over: boolean;
    /** The api's limit is drawn: it is the api's refusal that says why. */
    capped: boolean;
    describedBy: string | undefined;
    onText: (text: string) => void;
    below: ReactNode;
  };
}) {
  const refused =
    error instanceof ApiError && error.detail?.field === field.name ? (
      <span role="alert" className="text-worse">
        {error.message} {error.detail.suggestion}
      </span>
    ) : null;
  const legend = (
    <>
      {sentence(field.name)}
      {markOptional && field.required !== true && (
        <span className="text-ink-secondary"> optional</span>
      )}
    </>
  );
  if (field.type === "row")
    return (
      <RowField field={field} legend={legend}>
        {refused}
      </RowField>
    );
  if (field.options_from !== undefined)
    return (
      <ChoicesField
        field={field}
        from={field.options_from}
        entityKey={entityKey}
        legend={legend}
      >
        {refused}
      </ChoicesField>
    );
  if (field.type === "list")
    return (
      <PickList
        name={field.name}
        legend={legend}
        multiple={{ min: field.min ?? 0, max: field.max }}
        required={field.required}
        picks={(field.options ?? []).map((value) => ({
          value,
          label: sentence(value),
        }))}
      >
        {refused}
      </PickList>
    );
  if (field.type === "choice" && (field.options?.length ?? 0) > LIST_FROM)
    return (
      <PickList
        name={field.name}
        legend={legend}
        required={field.required}
        picks={(field.options ?? []).map((value) => ({
          value,
          label: sentence(value),
        }))}
      >
        {refused}
      </PickList>
    );
  if (field.type === "text" && (multiline || isLongText(field)))
    return (
      <LongText field={field} defaultValue={textOf(current, false)}>
        {refused}
      </LongText>
    );
  // A number that counts something has its unit inside, before the unit is known,
  // and is drawn large where it is all the form asks for.
  const counts = number !== undefined && field.unit !== undefined;
  const large = counts && number.alone;
  const labelled = (
    <label className="flex flex-col gap-1">
      <span>
        {sentence(field.name)}
        {markOptional && field.required !== true && field.type !== "bool" && (
          <span className="text-ink-secondary"> optional</span>
        )}
      </span>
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
      ) : field.type === "number" ? (
        // One structure whatever is known of the unit: React would draw another
        // as a new input, and what was typed would be gone.
        <span className="relative flex">
          <input
            className={
              counts
                ? `field w-full pr-20! tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none ${large ? "h-14! text-title font-semibold" : ""} ${number.over ? "border-worse!" : ""}`
                : "field w-full"
            }
            name={field.name}
            type="number"
            defaultValue={textOf(current, true)}
            required={field.required}
            min={field.min}
            max={number?.capped ? undefined : field.max}
            step="any"
            placeholder={large ? "0" : undefined}
            aria-invalid={number?.over || undefined}
            aria-describedby={number?.describedBy}
            onChange={(event) => number?.onText(event.target.value)}
          />
          {number?.unit != null && !isWord(number.unit) && (
            <span className="pointer-events-none absolute inset-y-0 right-4 flex items-center text-ink-secondary">
              {number.unit}
            </span>
          )}
        </span>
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
  return number === undefined ? (
    labelled
  ) : (
    <div className="flex flex-col gap-2">
      {labelled}
      {number.below}
    </div>
  );
}
