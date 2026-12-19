import { useCallback, useId, useState, type ReactNode } from "react";
import { sentence } from "../../../shell/text";
import type { Action } from "./data";

type Field = Action["fields"][number];

/** Text that may run past a line or two gets a box instead of a line. */
export const isLongText = (field: Field) =>
  field.type === "text" && (field.max ?? Infinity) > 120;

/** How close to the limit the count shows: the last fifth of it. */
const NEAR = 0.2;

function remaining(left: number) {
  const count = Math.abs(left);
  const characters = count === 1 ? "character" : "characters";
  return left < 0
    ? `${String(count)} ${characters} over the limit`
    : `${String(count)} ${characters} left`;
}

/** Postgres counts code points. Both controls expose normalized form values. */
function validateLength(
  box: HTMLInputElement | HTMLTextAreaElement,
  min: number | undefined,
  max: number | undefined,
) {
  const count = Array.from(box.value).length;
  box.setCustomValidity(
    max !== undefined && count > max
      ? remaining(max - count)
      : min !== undefined && count > 0 && count < min
        ? `Enter at least ${String(min)} characters.`
        : "",
  );
  return count;
}

export function ShortText({
  field,
  defaultValue,
}: {
  field: Field;
  defaultValue: string;
}) {
  const update = useCallback(
    (box: HTMLInputElement | null) => {
      if (box) validateLength(box, field.min, field.max);
    },
    [field.min, field.max],
  );
  return (
    <input
      ref={update}
      className="field"
      type="text"
      name={field.name}
      defaultValue={defaultValue}
      required={field.required}
      onChange={(event) => {
        update(event.currentTarget);
      }}
    />
  );
}

/** What a screen reader is told: once per mark passed, not on every key. */
function announced(left: number, near: number) {
  if (left < 0) return "Over the character limit";
  // Only marks inside the part of the limit where the count shows.
  const mark = [0, 20, near].find((limit) => limit <= near && left <= limit);
  if (mark === undefined) return "";
  return mark === 0
    ? "No characters left"
    : `${String(mark)} characters left or fewer`;
}

/** Where CSS cannot size a box to its text, grow it by hand. */
function grow(box: HTMLTextAreaElement) {
  if (typeof CSS !== "undefined" && CSS.supports("field-sizing", "content"))
    return;
  // The border is outside the scroll height. max-height still caps the box.
  if (box.scrollHeight > box.clientHeight)
    box.style.height = `${String(box.scrollHeight + 2)}px`;
}

/**
 * A text box that grows with what is typed, and says how much room is left
 * once the limit is near. `children` is the field's refusal, if it has one.
 */
export function LongText({
  field,
  defaultValue,
  onChange,
  children,
}: {
  field: Field;
  defaultValue: string;
  onChange?: (value: string) => void;
  children?: ReactNode;
}) {
  const id = useId();
  const [length, setLength] = useState(0);
  const update = useCallback(
    (box: HTMLTextAreaElement | null) => {
      if (box === null) return;
      setLength(validateLength(box, field.min, field.max));
      grow(box);
    },
    [field.min, field.max],
  );
  const left = field.max === undefined ? Infinity : field.max - length;
  const near = Math.floor((field.max ?? 0) * NEAR);
  const refused = Boolean(children);
  return (
    <div className="flex flex-col gap-1">
      {/* Above the box: below it, a phone scrolls it out of view while typing. */}
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id}>{sentence(field.name)}</label>
        <span
          id={`${id}-left`}
          className={`text-meta ${left < 0 ? "text-worse" : "text-ink-secondary"}`}
        >
          {left <= near ? remaining(left) : ""}
        </span>
      </div>
      <textarea
        ref={update}
        id={id}
        name={field.name}
        className="field field-sizing-content h-auto max-h-[50vh] min-h-28 w-full resize-y py-2"
        defaultValue={defaultValue}
        required={field.required}
        aria-invalid={refused || left < 0 || undefined}
        aria-describedby={refused ? `${id}-left ${id}-refused` : `${id}-left`}
        onChange={(event) => {
          update(event.currentTarget);
          onChange?.(event.currentTarget.value);
        }}
      />
      <p className="sr-only" aria-live="polite">
        {announced(left, near)}
      </p>
      {refused && <div id={`${id}-refused`}>{children}</div>}
    </div>
  );
}
