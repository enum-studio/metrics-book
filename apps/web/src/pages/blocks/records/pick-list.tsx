/**
 * One choice from a long list: a search box over radio buttons, so the keyboard and
 * a screen reader work as the browser has them. What is picked stays on screen
 * while the search narrows the list past it.
 */
import { useState, type ReactNode } from "react";

export type Pick = { value: string; label: string };

/** The most rows drawn at once; a search finds the rest. */
export const SHOWN = 50;

export function PickList({
  name,
  legend,
  picks,
  required,
  search,
  onSearch,
  more = false,
  status,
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
  children?: ReactNode;
}) {
  const [own, setOwn] = useState("");
  const [chosen, setChosen] = useState<Pick>();
  const sought = search ?? own;
  const found =
    onSearch === undefined
      ? picks.filter(({ value, label }) =>
          `${label} ${value}`.toLowerCase().includes(sought.toLowerCase()),
        )
      : picks;
  const first = found.slice(0, SHOWN);
  const drawn =
    chosen === undefined || first.some(({ value }) => value === chosen.value)
      ? first
      : [chosen, ...first];
  return (
    <fieldset className="flex min-w-0 flex-col gap-1">
      <legend className="mb-1">{legend}</legend>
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
      {status}
      <div className="grid max-h-56 overflow-y-auto rounded border border-border empty:hidden">
        {drawn.map((pick) => (
          <label
            key={pick.value}
            className="flex min-h-11 items-center gap-2 px-3 hover:bg-state-hover"
          >
            <input
              type="radio"
              name={name}
              value={pick.value}
              required={required}
              checked={chosen?.value === pick.value}
              onChange={() => {
                setChosen(pick);
              }}
            />
            <span className="min-w-0 break-words">
              {pick.label}
              {pick.label !== pick.value && (
                <span className="text-ink-secondary"> {pick.value}</span>
              )}
            </span>
          </label>
        ))}
      </div>
      {(more || found.length > SHOWN) && (
        <p className="text-meta text-ink-secondary">
          Search to find the others.
        </p>
      )}
      {children}
    </fieldset>
  );
}
