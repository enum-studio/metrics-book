import { useEffect, useId, useRef, useState } from "react";
import { FrequencyBars } from "./category-distribution";
import {
  percentFormat,
  ProfileDetails,
  profileComposition,
  type CompositionPart,
  type ProfileColumn,
} from "./profile-statistics";
import { createPortal } from "react-dom";
import type { PointerEvent } from "react";
export function profileRoleLabel(role: string) {
  return (
    (
      {
        boolean: "Boolean",
        category: "Category",
        text: "Text",
        structured_text: "Structured text",
        identifier: "Identifier",
        integer: "Integer",
        decimal: "Decimal",
        float: "Float",
        timestamp: "Timestamp",
        date: "Date",
        unknown: "Unclassified",
      } as Record<string, string>
    )[role] ?? role
  );
}

const reasons: Record<string, string> = {
  physical_type: "From the warehouse data type.",
  declared_role: "Declared in the project.",
  low_cardinality: "Inferred from repeated values in the inspected rows.",
  id_shape: "Inferred from identifier patterns.",
  structured_shape: "Inferred from a recurring email format.",
  code_shape: "Inferred from a recurring code format.",
  text_shape: "Inferred from the shape of the inspected text.",
  insufficient_sample: "Too little evidence to infer a more specific role.",
  unsupported_type: "This data type has no specialized profile.",
};

function CompositionBar({
  parts,
  count,
}: {
  parts: CompositionPart[];
  count: number;
}) {
  let offset = 0;
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 100 10"
      preserveAspectRatio="none"
      className="block h-full w-full overflow-hidden rounded-sm bg-sunken"
    >
      {parts.map((part, index) => {
        const width = count === 0 ? 0 : (part.count / count) * 100;
        const x = offset;
        offset += width;
        return (
          <rect
            key={index}
            className={part.tone}
            fill="currentColor"
            x={x}
            width={width}
            height="10"
          />
        );
      })}
    </svg>
  );
}

export function ColumnDistribution({
  column,
  description,
  count,
  sampled,
  previous,
  previousCount,
}: {
  column: ProfileColumn;
  description?: string | null;
  sampled: boolean;
  previous?: ProfileColumn;
  previousCount?: number;
  count: number;
}) {
  const [open, setOpen] = useState(false);
  const parts = profileComposition(column);
  const bins =
    column.numeric_distribution?.buckets ??
    column.temporal_distribution?.buckets;
  const peak = Math.max(1, ...(bins ?? []).map((bucket) => bucket.count));
  const filled =
    count === 0 ? "—" : percentFormat.format(column.non_null_count / count);
  return (
    <>
      <button
        className="flex w-full items-center gap-2 rounded-sm px-1 text-ink-secondary hover:bg-state-hover hover:text-ink"
        type="button"
        aria-label={"Statistics for " + column.name}
        aria-haspopup="dialog"
        title={count === 0 ? "No profiled rows" : filled + " filled"}
        onClick={() => {
          setOpen(true);
        }}
      >
        <span className="flex min-w-10 flex-1 items-center [&>svg]:h-2.5">
          {bins?.length ? (
            <svg
              aria-hidden="true"
              viewBox={`0 0 ${String(bins.length * 5)} 10`}
              preserveAspectRatio="none"
              className="w-full text-accent"
            >
              {bins.map((bucket, index) => {
                const height = (bucket.count * 10) / peak;
                return (
                  <rect
                    key={index}
                    x={index * 5}
                    y={10 - height}
                    width="4"
                    height={height}
                    fill="currentColor"
                  />
                );
              })}
            </svg>
          ) : parts.length === 0 ? (
            <span className="text-meta">Details</span>
          ) : (
            <CompositionBar parts={parts} count={count} />
          )}
        </span>
        <span className="shrink-0 text-right tabular-nums">
          {filled} <span className="text-meta">filled</span>
        </span>
      </button>
      {open &&
        createPortal(
          <ColumnStatistics
            column={column}
            description={description}
            previous={previous}
            previousCount={previousCount}
            parts={parts}
            count={count}
            sampled={sampled}
            filled={filled}
            onClose={() => {
              setOpen(false);
            }}
          />,
          document.body,
        )}
    </>
  );
}

function onBackdrop(event: PointerEvent<HTMLDialogElement>) {
  if (
    event.target !== event.currentTarget ||
    !event.isPrimary ||
    event.button !== 0
  )
    return false;
  const { left, right, top, bottom } =
    event.currentTarget.getBoundingClientRect();
  return (
    event.clientX < left ||
    event.clientX >= right ||
    event.clientY < top ||
    event.clientY >= bottom
  );
}

function ColumnStatistics({
  column,
  description,
  previous,
  previousCount,
  parts,
  count,
  sampled,
  filled,
  onClose,
}: {
  column: ProfileColumn;
  description?: string | null;
  previous?: ProfileColumn;
  previousCount?: number;
  parts: CompositionPart[];
  count: number;
  sampled: boolean;
  filled: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backdropPointer = useRef<number | null>(null);
  const frequencies = column.category_frequencies;
  const heading = useId();
  const previousParts = new Map(
    previous
      ? profileComposition(previous).map((part) => [part.label, part.count])
      : [],
  );
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      closedby="any"
      onPointerDown={(event) => {
        backdropPointer.current = onBackdrop(event) ? event.pointerId : null;
      }}
      onPointerCancel={() => {
        backdropPointer.current = null;
      }}
      onPointerUp={(event) => {
        const outside =
          backdropPointer.current === event.pointerId && onBackdrop(event);
        backdropPointer.current = null;
        // Native light dismiss also handles drag selection and touch on newer browsers.
        if (outside && !("closedBy" in HTMLDialogElement.prototype))
          event.currentTarget.close();
      }}
      aria-labelledby={heading}
      onClose={onClose}
      className="fixed inset-0 m-auto max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-xl overflow-y-auto rounded-lg border border-border bg-surface p-5 text-ink shadow-card backdrop:bg-(--scrim)"
    >
      <div className="mb-4 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id={heading} className="section-title wrap-anywhere">
            Statistics for <code>{column.name}</code>
          </h2>
          <p className="text-ink-muted">
            {count.toLocaleString()} {sampled ? "sampled" : "profiled"}{" "}
            {count === 1 ? "row" : "rows"}
            {count > 0 && " · " + filled + " filled"}
          </p>
        </div>
        <form method="dialog">
          <button className="mb-button primary" type="submit">
            Close
          </button>
        </form>
      </div>
      {description && <p className="mb-2 text-ink-secondary">{description}</p>}
      {column.classification && (
        <p className="mb-3">
          {profileRoleLabel(column.classification.role)} ·{" "}
          {reasons[column.classification.reason]}
        </p>
      )}
      {column.statistics_suppressed && (
        <p className="mb-3 text-ink-muted">
          Some statistics are withheld to protect small groups.
        </p>
      )}
      {count === 0 ? (
        <p className="text-ink-muted">
          No rows were captured for this profile.
        </p>
      ) : column.classification?.role === "category" ? (
        <>
          <p className="mb-4 text-ink-secondary">
            {column.distinct_count.toLocaleString()} distinct values ·{" "}
            {column.null_count.toLocaleString()} null rows
          </p>
          {frequencies ? (
            <section aria-label="Profiled category frequencies">
              <h3 className="section-title">Category frequencies</h3>
              <p className="mb-2 text-meta text-ink-muted">
                Share of all profiled rows
              </p>
              <FrequencyBars
                label="Category frequencies"
                total={count}
                buckets={parts}
              />
            </section>
          ) : (
            !column.statistics_suppressed && (
              <p className="text-ink-muted">
                This saved profile has no category frequencies.
              </p>
            )
          )}
        </>
      ) : (
        <>
          {column.classification?.role !== "date" &&
            column.classification?.role !== "timestamp" && (
              <CompositionDetails
                column={column}
                parts={parts}
                count={count}
                previousParts={previousParts}
                previousCount={previousCount}
              />
            )}
          <ProfileDetails column={column} count={count} />
        </>
      )}
    </dialog>
  );
}

function CompositionDetails({
  column,
  parts,
  count,
  previousParts,
  previousCount,
}: {
  column: ProfileColumn;
  parts: CompositionPart[];
  count: number;
  previousParts: Map<string, number>;
  previousCount?: number;
}) {
  if (!parts.length)
    return column.statistics_suppressed ||
      column.classification?.role === "identifier" ? null : (
      <p className="text-ink-muted">
        This saved profile has no distribution for this column.
      </p>
    );
  const role = column.classification?.role;
  const title =
    role === "boolean"
      ? "Boolean values"
      : role === "integer" || role === "decimal" || role === "float"
        ? "Sign and missing values"
        : role === "identifier"
          ? "Key multiplicity"
          : role === "text" || role === "structured_text"
            ? "Text length"
            : "Value counts";
  return (
    <section aria-label={title}>
      <h3 className="section-title">{title}</h3>
      <p className="mb-2 text-meta text-ink-muted">
        Share of all profiled rows
      </p>
      <div className="mb-2 h-5">
        <CompositionBar parts={parts} count={count} />
      </div>
      <dl className="divide-y divide-border">
        {parts.map((part) => {
          const previousValue = previousParts.get(part.label);
          return (
            <div
              key={part.label}
              className="flex items-center justify-between gap-4 py-2"
            >
              <dt className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={
                    "size-2.5 shrink-0 rounded-sm bg-current " + part.tone
                  }
                />
                {part.label}
              </dt>
              <dd className="shrink-0 text-right tabular-nums">
                {part.count.toLocaleString()} ·{" "}
                {percentFormat.format(part.count / count)}
                {previousCount !== undefined &&
                  previousCount > 0 &&
                  previousValue !== undefined && (
                    <div className="text-meta text-ink-muted">
                      {percentFormat.format(previousValue / previousCount)}{" "}
                      previously
                    </div>
                  )}
              </dd>
            </div>
          );
        })}
      </dl>
      {parts[0]?.label === "Distinct values" && (
        <p className="mt-2 text-ink-muted">
          Each distinct value is counted once. Additional occurrences are the
          remaining non-null rows.
        </p>
      )}
    </section>
  );
}
