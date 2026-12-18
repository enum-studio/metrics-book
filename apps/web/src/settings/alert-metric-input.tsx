import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { treeQuery } from "../api/catalog";
import { allMetrics } from "../catalog/metrics";
import { sentence } from "../shell/text";

export function AlertMetricInput({
  value,
  onChange,
  demo,
  label = "Metric",
}: {
  /** The field's name: "Watch" on the alert sheet. */
  label?: string;
  value: string;
  onChange: (value: string) => void;
  demo: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const tree = useQuery(treeQuery);
  // Away from the field a chosen metric reads by its name, not its key.
  const known = tree.data
    ? allMetrics(tree.data).find(
        (metric) => `${metric.dataset}.${metric.name}` === value,
      )
    : undefined;
  const shown =
    focused || known === undefined
      ? value
      : (known.label ?? sentence(known.name));
  return (
    <div
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        // Escape closes the open list alone, not the sheet around it.
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <label htmlFor={id} className="grid gap-1.5 font-semibold">
        {label}
        <input
          id={id}
          className="field font-normal"
          name="metric"
          autoComplete="off"
          value={shown}
          title={value}
          placeholder="Find a metric by name"
          onFocus={() => {
            setFocused(true);
            setOpen(!demo);
          }}
          onBlur={() => {
            setFocused(false);
          }}
          onChange={(event) => {
            onChange(event.target.value);
            setOpen(!demo);
          }}
        />
      </label>
      {open && (
        <MetricMatches
          value={value}
          pick={(name) => {
            onChange(name);
            document.getElementById(id)?.focus();
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function MetricMatches({
  value,
  pick,
}: {
  value: string;
  pick: (value: string) => void;
}) {
  const tree = useQuery(treeQuery);
  const query = value.trim().toLowerCase();
  const choices = tree.data
    ? allMetrics(tree.data)
        .map((metric) => ({
          name: `${metric.dataset}.${metric.name}`,
          label: metric.label ?? sentence(metric.name),
        }))
        .filter((metric) =>
          (metric.name + " " + metric.label).toLowerCase().includes(query),
        )
        .slice(0, 12)
    : [];
  return (
    <div
      className="absolute z-30 mt-1 max-h-56 w-full overflow-auto rounded border border-border bg-surface p-1 shadow-sheet"
      role="group"
      aria-label="Matching metrics"
    >
      {choices.length ? (
        choices.map((metric) => (
          <button
            type="button"
            className="grid w-full rounded px-2 py-1.5 text-start hover:bg-state-hover focus-visible:bg-sunken"
            key={metric.name}
            onClick={() => {
              pick(metric.name);
            }}
          >
            <span>{metric.label}</span>
            <span className="text-xs text-ink-secondary wrap-anywhere">
              {metric.name}
            </span>
          </button>
        ))
      ) : (
        <p role="status" className="px-2 py-1 text-ink-secondary">
          {tree.isPending
            ? "Loading metrics…"
            : tree.isError
              ? "Couldn’t load the catalog. Enter a dataset.metric name."
              : "No matching metrics."}
        </p>
      )}
    </div>
  );
}
