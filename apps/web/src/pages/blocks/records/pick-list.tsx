/**
 * One choice from a long list, or several: a search box over radio buttons or
 * checkboxes, so the keyboard and a screen reader work as the browser has them.
 * What is picked stays on screen while the search narrows the list past it. A
 * short list of several is checkboxes alone, with no search.
 */
import { useState, type ReactNode } from "react";
import { spelled } from "../../../reports/unseen";
import { sentence } from "../../../shell/text";

export type Pick = { value: string; label: string };

/** What each picked value was called where the person picked it. */
export type PickedLabels = ReadonlyMap<string, string>;
const picked = (name: string, value: string) => JSON.stringify([name, value]);

/** The labels of what is picked in a form now, read as it is sent. */
export const pickedLabels = (form: HTMLFormElement): PickedLabels =>
  new Map(
    [...form.querySelectorAll<HTMLInputElement>("input[data-label]")].flatMap(
      ({ name, value, checked, dataset: { label } }) =>
        checked && label !== undefined
          ? [[picked(name, value), label] as const]
          : [],
    ),
  );
export const labelOfPick = (
  labels: PickedLabels | undefined,
  name: string,
  value: string,
) => labels?.get(picked(name, value));

/** More choices than this are searched; fewer stand on the screen as they are. */
export const LIST_FROM = 7;

/** The most rows drawn at once; a search finds the rest. */
export const SHOWN = 50;

/** How many to tick, where the field says less than all or more than one. */
function counted(
  { min, max }: { min: number; max?: number | undefined },
  offered: number,
) {
  const least = min > 1 ? min : null;
  const most = max !== undefined && max < offered ? max : null;
  if (least !== null && most !== null)
    return least === most
      ? `Pick ${String(most)}.`
      : `Pick ${String(least)} to ${String(most)}.`;
  if (least !== null) return `Pick at least ${String(least)}.`;
  return most === null ? null : `Pick up to ${String(most)}.`;
}

export function PickList({
  name,
  legend,
  picks,
  required,
  search,
  onSearch,
  more = false,
  status,
  multiple,
  children,
}: {
  name: string;
  legend: ReactNode;
  /** Already narrowed by the search, or by it here where `onSearch` is absent. */
  picks: readonly Pick[];
  required?: boolean | undefined;
  search?: string;
  /** Given where the server searches; else the list is narrowed here. */
  onSearch?: (search: string) => void;
  /** More than these hold the search. */
  more?: boolean;
  /** What is said in place of choices: waiting, none, or the refusal. */
  status?: ReactNode;
  /** Given for a list: how few and how many may be ticked. */
  multiple?: { min: number; max?: number | undefined } | undefined;
  children?: ReactNode;
}) {
  const [own, setOwn] = useState("");
  const [chosen, setChosen] = useState<readonly Pick[]>([]);
  const ticked = (value: string) => chosen.some((each) => each.value === value);
  // A short list of several is all on the screen, so there is nothing to search.
  const searched = multiple === undefined || picks.length > LIST_FROM;
  const most = multiple?.max;
  const full = most !== undefined && chosen.length >= most;
  const sought = search ?? own;
  const found =
    onSearch === undefined
      ? picks.filter(({ value, label }) =>
          `${label} ${value}`.toLowerCase().includes(sought.toLowerCase()),
        )
      : picks;
  const first = found.slice(0, SHOWN);
  const drawn = [
    ...chosen.filter(
      (pick) => !first.some(({ value }) => value === pick.value),
    ),
    ...first,
  ];
  const tick = (pick: Pick) => {
    if (multiple === undefined) setChosen([pick]);
    else
      setChosen(
        ticked(pick.value)
          ? chosen.filter(({ value }) => value !== pick.value)
          : [...chosen, pick],
      );
  };
  return (
    <fieldset className="flex min-w-0 flex-col gap-1">
      <legend className="mb-1">{legend}</legend>
      {searched && (
        <input
          type="search"
          className="field w-full"
          aria-label={`Search ${name.replaceAll("_", " ")}`}
          placeholder="Search"
          value={sought}
          onChange={(event) => {
            setOwn(event.target.value);
            onSearch?.(event.target.value);
          }}
          // Enter here searches; it never presses the action.
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
        />
      )}
      {status}
      <div
        className={`grid overflow-y-auto rounded border border-border empty:hidden ${searched ? "max-h-56" : ""}`}
      >
        {drawn.map((pick) => (
          <label
            key={pick.value}
            className="flex min-h-11 items-center gap-2 px-3 hover:bg-state-hover"
          >
            <input
              type={multiple === undefined ? "radio" : "checkbox"}
              name={name}
              value={pick.value}
              data-label={pick.label}
              // Of checkboxes, the browser asks for one while none is ticked.
              required={
                multiple === undefined
                  ? required
                  : required === true && chosen.length === 0
              }
              disabled={multiple !== undefined && full && !ticked(pick.value)}
              checked={ticked(pick.value)}
              onChange={() => {
                tick(pick);
              }}
            />
            <span className="min-w-0 break-words">
              {/* Marks that draw nothing or turn the text around are written out. */}
              {spelled(pick.label)}
              {/* A declared option's label is its value in words: said once. */}
              {![pick.value, sentence(pick.value)].includes(pick.label) && (
                <span className="text-ink-secondary">
                  {" "}
                  {spelled(pick.value)}
                </span>
              )}
            </span>
          </label>
        ))}
      </div>
      {multiple !== undefined && counted(multiple, picks.length) !== null && (
        <p className="text-meta text-ink-secondary">
          {counted(multiple, picks.length)}
        </p>
      )}
      {(more || found.length > SHOWN) && (
        <p className="text-meta text-ink-secondary">
          Search to find the others.
        </p>
      )}
      {children}
    </fieldset>
  );
}
