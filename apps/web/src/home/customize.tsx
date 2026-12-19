import { useQuery } from "@tanstack/react-query";
import { Check, GripVertical, Plus, Search, X } from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { pinsQuery, refusalText, type Pin } from "../saved/queries";
import { Highlight, metricSearch, queryWords } from "../shell/command-menu";
import { SideSheet } from "../shell/side-sheet";
import { sectionOn, useUi } from "../shell/ui";
import { moved, useKeyNumberChoice } from "./data";
import { VALUE_TILES } from "./figures";
import { ICON_BUTTON, TAP } from "./parts";

/** A metric the panel can name: its target, as pins name it, and its words. */
export type Choice = {
  target: string;
  label: string;
  area: string | null;
  /** Pinned once, and no longer the person's to open: it draws no number. */
  gone?: boolean;
};

const SEARCH_WAIT_MS = 150;
const FULL = `Home shows ${String(VALUE_TILES)} numbers. Remove one to add another.`;

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((each, index) => each === b[index]);

/**
 * The metrics a search finds: those whose name or area holds every word, at
 * once, then what the app's search adds, which knows aliases and meaning.
 */
function useFound(query: string, metrics: readonly Choice[]): Choice[] {
  const typed = query.trim();
  const ui = useUi();
  const [searched, setSearched] = useState(typed);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearched(typed);
    }, SEARCH_WAIT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [typed]);
  const answer = useQuery({
    ...metricSearch(searched),
    enabled: searched !== "" && sectionOn(ui, "catalog"),
  });
  if (typed === "") return [...metrics];
  const words = queryWords(query);
  const named = metrics.filter(({ target, label, area }) => {
    const text = `${label} ${target} ${area ?? ""}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const listed = new Set(named.map((each) => each.target));
  const byTarget = new Map(metrics.map((each) => [each.target, each]));
  const meant = (searched === typed ? (answer.data?.anchors ?? []) : [])
    .filter((hit) => !hit.from_template)
    .flatMap((hit) => {
      const target = hit.id.replace(/^[^:]+:/u, "");
      const metric = byTarget.get(target);
      return metric === undefined || listed.has(target) ? [] : [metric];
    });
  return [...named, ...meant];
}

/**
 * Chooses the home's key numbers: a search over the metrics the person may
 * see, and the chosen ones in their order. The choice is the person's metric
 * pins. Until they have one it starts as the standard key numbers, the team's
 * or the project's, and a choice equal to those keeps no pins, so the home
 * follows them again.
 * It stops at the numbers the home draws. A person who pinned more than that
 * from the metrics' own pages keeps them until they remove some.
 * Nothing is stored before Save.
 */
export function CustomizeKeyNumbers({
  standard,
  metrics,
  opener,
  onClose,
}: {
  /** The team's or the project's key numbers, by target, in order. */
  standard: readonly string[];
  metrics: readonly Choice[];
  opener: HTMLElement | null;
  onClose: () => void;
}) {
  const pins = useQuery(pinsQuery);
  const held = (pins.data?.items ?? [])
    .filter((pin) => pin.kind === "metric")
    .toSorted((a, b) => a.position - b.position);
  const own = held.some((pin) => pin.state === "ok");
  const [chosen, setChosen] = useState<readonly string[]>(() =>
    own ? held.map((pin) => pin.target) : standard,
  );
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  // Read out from inside the dialog: the page behind it is inert.
  const [said, setSaid] = useState("");
  const save = useKeyNumberChoice();
  const field = useRef<HTMLInputElement>(null);
  const listId = useId();
  const found = useFound(query, metrics);
  const searching = query.trim() !== "";
  const options = searching
    ? found
    : found.filter((each) => !chosen.includes(each.target));
  const shown = Math.min(active, options.length - 1);
  const optionId = (index: number) => `${listId}-${String(index)}`;
  const words = queryWords(query);

  useEffect(() => {
    field.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (shown >= 0)
      document
        .getElementById(`${listId}-${String(shown)}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [shown, listId]);

  const named = new Map(metrics.map((each) => [each.target, each]));
  const gone = new Map(
    held
      .filter((pin) => pin.state !== "ok")
      .map((pin): [string, Pin] => [pin.target, pin]),
  );
  const choiceOf = (target: string): Choice => {
    const pin = gone.get(target);
    const known = named.get(target);
    if (pin === undefined && known !== undefined) return known;
    return {
      target,
      label:
        known?.label ??
        held.find((each) => each.target === target)?.label ??
        target,
      area:
        pin === undefined
          ? null
          : pin.state === "hidden"
            ? "Hidden for you"
            : "No longer available",
      gone: pin !== undefined,
    };
  };
  const drawn = chosen.filter((target) => !gone.has(target)).length;
  const full = drawn >= VALUE_TILES;
  // While it saves, the choice stays as sent and the panel stays open, so
  // two saves never mix and a refusal has somewhere to show.
  const busy = save.isPending;
  const leave = () => {
    if (!busy) onClose();
  };
  const change = (next: readonly string[]) => {
    if (save.isError) save.reset();
    setChosen(next);
  };
  const toggle = ({ target, label }: Choice) => {
    if (busy) return;
    if (chosen.includes(target)) {
      change(chosen.filter((each) => each !== target));
      setSaid(`Removed ${label}`);
    } else if (full) {
      setSaid(FULL);
    } else {
      change([...chosen, target]);
      setSaid(`Added ${label}`);
      setQuery("");
      setActive(-1);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const count = options.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (count === 0) return;
      setActive(
        event.key === "ArrowDown"
          ? (shown + 1) % count
          : (shown <= 0 ? count : shown) - 1,
      );
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = options[searching ? Math.max(shown, 0) : shown];
      if (option !== undefined) toggle(option);
    } else if (event.key === "Escape" && query !== "") {
      // The first Escape empties the field; the next one closes the panel.
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setActive(-1);
    }
  };
  const standing = same(chosen, standard);
  // An empty choice is the standard only where the project names no numbers.
  const blocked = busy || (chosen.length === 0 && !standing);

  const results = (
    <div
      id={listId}
      role="listbox"
      aria-label="Metrics"
      aria-multiselectable="true"
    >
      {options.map((option, index) => {
        const on = chosen.includes(option.target);
        const off = full && !on;
        const Icon = on ? Check : Plus;
        return (
          <div
            key={option.target}
            id={optionId(index)}
            role="option"
            aria-selected={on}
            aria-disabled={off || undefined}
            data-active={index === shown || undefined}
            data-option={option.target}
            className="opt-row aria-disabled:cursor-default aria-disabled:text-ink-muted data-active:bg-sunken max-lg:min-h-(--tap) pointer-coarse:min-h-(--tap)"
            title={option.target}
            onPointerDown={(event) => {
              // The caret stays in the field, so the keys work after a click.
              event.preventDefault();
            }}
            onClick={() => {
              toggle(option);
            }}
          >
            <Icon
              size={16}
              strokeWidth={1.5}
              aria-hidden="true"
              className="shrink-0 text-ink-muted"
            />
            {/* Wraps: names that share a start must stay apart. */}
            <span className="command-label whitespace-normal! py-1">
              <Highlight text={option.label} words={words} />
            </span>
            {option.area !== null && (
              <span className="ml-auto max-w-2/5 shrink-0 truncate pl-2 text-meta text-ink-muted">
                {option.area}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );

  return (
    <SideSheet
      label="Customize key numbers"
      heading={
        <span className="text-ui font-semibold text-ink">Key numbers</span>
      }
      opener={opener}
      onClose={leave}
      footer={
        <>
          <button
            type="button"
            className="mb-button primary"
            aria-disabled={blocked || undefined}
            onClick={() => {
              if (blocked) return;
              save.mutate(standing ? [] : chosen, { onSuccess: onClose });
            }}
          >
            {busy ? "Saving" : "Save"}
          </button>
          <button
            type="button"
            className="mb-button"
            aria-disabled={busy || undefined}
            onClick={leave}
          >
            Cancel
          </button>
          {save.isError && (
            <p role="alert" className="basis-full text-meta text-worse">
              {refusalText(save.error, "Your key numbers could not be saved.")}
            </p>
          )}
        </>
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4" data-customize>
        <p role="status" className="sr-only">
          {said}
        </p>
        <label className="relative flex items-center">
          <Search
            size={15}
            strokeWidth={1.75}
            aria-hidden="true"
            className="pointer-events-none absolute left-3 text-ink-muted"
          />
          <input
            ref={field}
            type="text"
            role="combobox"
            aria-label="Search metrics"
            aria-expanded={options.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={shown >= 0 ? optionId(shown) : undefined}
            placeholder="Search metrics"
            autoComplete="off"
            spellCheck={false}
            className="field w-full pl-9"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(event.target.value.trim() === "" ? -1 : 0);
            }}
            onKeyDown={onKeyDown}
          />
        </label>
        {full && (
          <p className="text-ink-secondary" data-full>
            {FULL}
          </p>
        )}
        {searching &&
          (options.length > 0 ? (
            results
          ) : (
            <p role="status" className="text-ink-secondary">
              No metric found
            </p>
          ))}
        <section aria-labelledby={`${listId}-chosen`}>
          <div className="mb-1 flex min-h-(--tap) items-center justify-between gap-3">
            <h3 id={`${listId}-chosen`} className="font-medium">
              On your home{" "}
              <span className="font-normal text-ink-muted tabular-nums">
                {drawn} of {VALUE_TILES}
              </span>
            </h3>
            {!standing && (
              <button
                type="button"
                className={`link ${TAP}`}
                onClick={() => {
                  if (busy) return;
                  change(standard);
                  setSaid("Back to the standard numbers");
                  field.current?.focus();
                }}
              >
                Back to the standard numbers
              </button>
            )}
          </div>
          <Chosen
            choices={chosen.map(choiceOf)}
            locked={busy}
            onEmpty={() => {
              field.current?.focus();
            }}
            onMove={(from, to) => {
              change(moved(chosen, from, to));
              setSaid(
                `${choiceOf(chosen[from] ?? "").label}, ${String(to + 1)} of ${String(chosen.length)}`,
              );
            }}
            onRemove={toggle}
          />
        </section>
        {!searching && options.length > 0 && (
          <section aria-labelledby={`${listId}-more`}>
            <h3 id={`${listId}-more`} className="mb-1 font-medium">
              More metrics
            </h3>
            {results}
          </section>
        )}
      </div>
    </SideSheet>
  );
}

/**
 * The chosen metrics in their order. A row moves by its handle: dragged, or
 * with the arrow keys while the handle has focus.
 */
function Chosen({
  choices,
  locked,
  onEmpty,
  onMove,
  onRemove,
}: {
  choices: Choice[];
  /** The choice is being saved: nothing moves or leaves. */
  locked: boolean;
  /** The last row was removed, and focus with it. */
  onEmpty: () => void;
  onMove: (from: number, to: number) => void;
  onRemove: (choice: Choice) => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<{ target: string; pointer: number } | null>(
    null,
  );
  const dragged = drag?.target;
  const order = useRef({ targets: [] as string[], onMove });
  /**
   * The control that takes focus once the list is drawn again: the moved
   * row's handle, or Remove on the row that took the removed one's place.
   */
  const refocus = useRef<{ control: string; at: number } | null>(null);
  useLayoutEffect(() => {
    order.current = { targets: choices.map((each) => each.target), onMove };
    if (refocus.current === null) return;
    const { control, at } = refocus.current;
    refocus.current = null;
    const controls = list.current?.querySelectorAll<HTMLElement>(control) ?? [];
    if (controls.length === 0) onEmpty();
    else controls[Math.min(at, controls.length - 1)]?.focus();
  });
  // The rows after the last one the home draws a number for.
  const bare = choices.filter((each) => each.gone !== true)[VALUE_TILES];
  useEffect(() => {
    if (drag === null) return;
    // The window hears the pointer: the row itself moves in the page under it.
    const follow = (event: PointerEvent) => {
      if (event.pointerId !== drag.pointer) return;
      const { targets, onMove: move } = order.current;
      const from = targets.indexOf(drag.target);
      const rows = [
        ...(list.current?.querySelectorAll<HTMLElement>("[data-chosen]") ?? []),
      ];
      const to = rows.findIndex((row) => {
        const box = row.getBoundingClientRect();
        return event.clientY >= box.top && event.clientY < box.bottom;
      });
      if (from >= 0 && to >= 0 && to !== from) move(from, to);
    };
    const drop = (event: PointerEvent) => {
      if (event.pointerId === drag.pointer) setDrag(null);
    };
    window.addEventListener("pointermove", follow);
    window.addEventListener("pointerup", drop);
    window.addEventListener("pointercancel", drop);
    return () => {
      window.removeEventListener("pointermove", follow);
      window.removeEventListener("pointerup", drop);
      window.removeEventListener("pointercancel", drop);
    };
  }, [drag]);
  return (
    <ul ref={list} className="grid">
      {choices.map((choice, index) => (
        <Fragment key={choice.target}>
          {choice === bare && (
            <li className="mt-2 border-t border-border pt-2 text-meta text-ink-muted">
              Without a number
            </li>
          )}
          <li
            data-chosen={choice.target}
            className={`flex min-h-10 min-w-0 items-center gap-1 rounded-control max-lg:min-h-(--tap) pointer-coarse:min-h-(--tap) ${dragged === choice.target ? "bg-sunken" : ""}`}
          >
            <button
              type="button"
              data-handle
              aria-label={`Move ${choice.label}, ${String(index + 1)} of ${String(choices.length)}`}
              title="Drag, or press the arrow keys"
              className={`${ICON_BUTTON} touch-none ${dragged === choice.target ? "cursor-grabbing" : "cursor-grab"}`}
              onPointerDown={(event) => {
                if (event.button === 0 && drag === null && !locked)
                  setDrag({ target: choice.target, pointer: event.pointerId });
              }}
              onKeyDown={(event) => {
                const to =
                  event.key === "ArrowUp"
                    ? index - 1
                    : event.key === "ArrowDown"
                      ? index + 1
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? choices.length - 1
                          : index;
                if (to === index || to < 0 || to >= choices.length) return;
                event.preventDefault();
                if (locked) return;
                refocus.current = { control: "[data-handle]", at: to };
                onMove(index, to);
              }}
            >
              <GripVertical size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <span
              className="min-w-0 flex-1 truncate max-sm:text-body"
              title={`${choice.label} (${choice.target})`}
            >
              {choice.label}
            </span>
            {choice.area !== null && (
              <span className="max-w-2/5 truncate text-meta text-ink-muted">
                {choice.area}
              </span>
            )}
            <button
              type="button"
              data-remove
              aria-label={`Remove ${choice.label}`}
              title="Remove"
              className={ICON_BUTTON}
              onClick={() => {
                if (locked) return;
                refocus.current = { control: "[data-remove]", at: index };
                onRemove(choice);
              }}
            >
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </li>
        </Fragment>
      ))}
    </ul>
  );
}
