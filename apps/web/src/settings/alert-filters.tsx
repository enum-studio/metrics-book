import { useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { ApiError } from "../api/client";
import { optionsQuery } from "../pages/data";
import { useNameOf } from "../pages/value-names";
import { Select } from "../shell/page";
import { RefusalState } from "../shell/states";
import type { AlertFilter } from "./alert-preview-data";
import type { MetricFacts } from "./alert-words";

/** The API's limits on a rule's filters. */
const MOST_FILTERS = 5;
const MOST_VALUES = 20;

/** The values a filter keeps, in words: "Jackets, Shoes". */
export function useFilterWords() {
  const nameOf = useNameOf();
  return (filter: AlertFilter) =>
    filter.values
      .map((value: string | number | boolean) =>
        typeof value === "string" ? nameOf(value, filter.field) : String(value),
      )
      .join(", ");
}

/** A searchable list of a field's values, several at once. */
function Values({
  field,
  dataset,
  chosen,
  onChange,
  label,
}: {
  field: string;
  dataset: string;
  chosen: readonly (string | number | boolean)[];
  onChange: (values: (string | number | boolean)[]) => void;
  label: string;
}) {
  const nameOf = useNameOf();
  const [search, setSearch] = useState("");
  const options = useQuery(optionsQuery(field, dataset));
  const shown = (options.data?.values ?? []).filter((value) =>
    `${value} ${nameOf(value, field)}`
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  const full = chosen.length >= MOST_VALUES;
  return (
    <div className="grid gap-2">
      <input
        type="search"
        className="field"
        aria-label={`Search ${label}`}
        placeholder="Search"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
        }}
      />
      {options.error instanceof ApiError && (
        <RefusalState error={options.error} />
      )}
      {options.isPending && (
        <p role="status" className="text-ink-secondary">
          Loading values
        </p>
      )}
      {options.data?.values.length === 0 && (
        <p className="text-ink-secondary">No values to choose from.</p>
      )}
      <div className="grid max-h-56 overflow-y-auto rounded border border-border">
        {shown.map((value) => {
          const on = chosen.includes(value);
          return (
            <label
              key={value}
              className="flex min-h-9 items-center gap-2 px-3 hover:bg-state-hover"
              title={value}
            >
              <input
                type="checkbox"
                checked={on}
                disabled={!on && full}
                onChange={(event) => {
                  onChange(
                    event.target.checked
                      ? [...chosen, value]
                      : chosen.filter((each) => each !== value),
                  );
                }}
              />
              <span className="min-w-0 truncate">{nameOf(value, field)}</span>
            </label>
          );
        })}
      </div>
      {full && (
        <p className="text-meta text-ink-secondary">
          An alert keeps at most {String(MOST_VALUES)} values of one field.
        </p>
      )}
    </div>
  );
}

/**
 * The rule's filters as chips, each "is one of" its values, and "+ Filter"
 * to add one on a field the metric can be split by. Opens in place: a list
 * anchored outside the sheet would sit under its modal layer.
 */
export function AlertFilters({
  facts,
  filters,
  onChange,
  disabled = false,
}: {
  facts: MetricFacts | undefined;
  filters: readonly AlertFilter[];
  onChange: (filters: AlertFilter[]) => void;
  disabled?: boolean;
}) {
  const words = useFilterWords();
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const dataset = facts?.name.split(".")[0] ?? "";
  const unused = (facts?.fields ?? []).filter(
    (field) => !filters.some((filter) => filter.field === field),
  );
  const set = (field: string, values: (string | number | boolean)[]) => {
    const others = filters.filter((filter) => filter.field !== field);
    onChange(
      values.length === 0
        ? others
        : filters.some((filter) => filter.field === field)
          ? filters.map((filter) =>
              filter.field === field ? { field, values } : filter,
            )
          : [...others, { field, values }],
    );
  };
  const editing = open ?? null;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {filters.map((filter) => (
          <span
            key={filter.field}
            className={`chip dim-chip ${editing === filter.field ? "on" : ""}`}
          >
            <button
              type="button"
              className="dim-open"
              aria-expanded={editing === filter.field}
              disabled={disabled}
              onClick={() => {
                setAdding(false);
                setOpen(editing === filter.field ? null : filter.field);
              }}
            >
              <span className="chip-k">
                {facts?.fieldName(filter.field) ?? filter.field}:
              </span>
              <span className="chip-v">{words(filter)}</span>
            </button>
            <button
              type="button"
              className="icon-button size-7"
              aria-label={`Remove the ${facts?.fieldName(filter.field) ?? filter.field} filter`}
              disabled={disabled}
              onClick={() => {
                setOpen(null);
                set(filter.field, []);
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </span>
        ))}
        {facts !== undefined &&
          unused.length > 0 &&
          filters.length < MOST_FILTERS && (
            <button
              type="button"
              className="link inline-flex items-center gap-1"
              aria-expanded={adding}
              disabled={disabled}
              onClick={() => {
                setOpen(null);
                setAdding(!adding);
              }}
            >
              <Plus size={14} aria-hidden="true" /> Filter
            </button>
          )}
      </div>
      {adding && facts !== undefined && (
        <div className="grid gap-2 rounded-card border border-border p-3">
          <label className="grid gap-1">
            <span className="text-ink-secondary">Only count</span>
            <Select
              value=""
              onChange={(event) => {
                const field = event.target.value;
                if (!field) return;
                setAdding(false);
                setOpen(field);
              }}
            >
              <option value="">Choose a field</option>
              {unused.map((field) => (
                <option key={field} value={field}>
                  {facts.fieldName(field)}
                </option>
              ))}
            </Select>
          </label>
        </div>
      )}
      {editing !== null && facts !== undefined && (
        <div className="grid gap-2 rounded-card border border-border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">
              {facts.fieldName(editing)} is one of
            </span>
            <button
              type="button"
              className="mb-button"
              onClick={() => {
                setOpen(null);
              }}
            >
              Done
            </button>
          </div>
          <Values
            field={editing}
            dataset={dataset}
            label={facts.fieldName(editing)}
            chosen={
              filters.find((filter) => filter.field === editing)?.values ?? []
            }
            onChange={(values) => {
              set(editing, values);
            }}
          />
        </div>
      )}
    </div>
  );
}
