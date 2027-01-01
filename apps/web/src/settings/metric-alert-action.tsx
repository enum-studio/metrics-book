import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bell, ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { treeQuery } from "../api/catalog";
import { allMetrics } from "../catalog/metrics";
import { ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";

export function MetricAlertAction({
  names,
  areas = [],
  context,
}: {
  names: readonly string[];
  areas?: readonly string[];
  context: "page" | "report";
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const choicesId = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !container.current?.contains(event.target)
      )
        setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);
  if (names.length === 0 && areas.length === 0) return null;
  return (
    <div
      ref={container}
      data-metric-alert-action
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      className="relative"
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="mb-button"
        title="Set up alert"
        aria-expanded={open}
        aria-controls={open ? choicesId : undefined}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Bell size={16} aria-hidden="true" />
        <span className="button-words">Set up alert</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open && (
        <div
          id={choicesId}
          role="group"
          aria-label={`Metrics in this ${context}`}
          className="mt-1 w-64 max-w-[calc(100vw-2.5rem)] rounded border border-border bg-surface p-1 shadow-sheet sm:absolute sm:right-0 sm:top-full sm:z-30"
        >
          <p className="px-2 py-1 text-ink-secondary">Choose a metric</p>
          <MetricChoices names={names} areas={areas} context={context} />
        </div>
      )}
    </div>
  );
}

function MetricChoices({
  names,
  areas,
  context,
}: {
  names: readonly string[];
  areas: readonly string[];
  context: "page" | "report";
}) {
  const catalog = useQuery(treeQuery);
  if (catalog.isError) return <ErrorState error={catalog.error} />;
  if (catalog.isPending) return <Loading what="metrics" />;
  const referenced = new Set(names);
  const choices = allMetrics(catalog.data)
    .filter(
      (metric) =>
        referenced.has(`${metric.dataset}.${metric.name}`) ||
        areas.includes(metric.area),
    )
    .map((metric) => ({
      name: `${metric.dataset}.${metric.name}`,
      label: metric.label ?? sentence(metric.name),
      dataset: metric.dataset,
    }));
  if (choices.length === 0)
    return (
      <p className="px-2 py-1 text-ink-secondary">
        No metrics from this {context} are available to you.
      </p>
    );
  return (
    <>
      <ul className="max-h-72 overflow-y-auto">
        {choices.map(({ name, label, dataset }) => (
          <li key={name}>
            <Link
              to="/settings/alerts"
              hash="draft-alert"
              search={{ metric: name }}
              className="grid rounded px-2 py-1.5 wrap-anywhere hover:bg-state-hover focus-visible:bg-sunken"
              title={name}
            >
              <span>{label}</span>
              <span className="text-xs text-ink-secondary">
                {sentence(dataset)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <p className="px-2 py-1 text-xs text-ink-secondary">
        The alert uses its own period and grouping.
      </p>
    </>
  );
}
