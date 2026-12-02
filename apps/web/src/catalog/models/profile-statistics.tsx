import { FrequencyBars } from "./category-distribution";
import type { operations } from "../../api/schema";

type Profile = NonNullable<
  operations["get_model_profile"]["responses"][200]["content"]["application/json"]["profile"]
>;

export type ProfileColumn = Profile["columns"][number];

export type CompositionPart = { label: string; count: number; tone: string };

export const percentFormat = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 2,
});

const metricLabels = {
  true_count: "True",
  false_count: "False",
  positive_count: "Positive",
  blank_count: "Empty strings",
  length_1_to_8_count: "1–8 characters",
  length_9_to_32_count: "9–32 characters",
  length_33_to_128_count: "33–128 characters",
  length_over_128_count: "More than 128 characters",
  zero_count: "Zero",
  negative_count: "Negative",
  non_finite_count: "Non-finite",
} as const;

const tones = [
  "text-accent",
  "text-input",
  "text-ink-secondary",
  "text-ink-muted",
  "text-strong",
];

function part(label: string, count: number, tone = "text-accent") {
  return { label, count, tone };
}

function measuredParts(
  column: ProfileColumn,
  keys: readonly (keyof typeof metricLabels)[],
): CompositionPart[] {
  const metrics = column.metrics;
  if (!metrics) return [];
  const parts = keys.flatMap((key, index) => {
    const value = metrics[key];
    return value === undefined
      ? []
      : [part(metricLabels[key], value, tones[index])];
  });
  if (
    parts.length !== keys.length ||
    parts.reduce((sum, item) => sum + item.count, 0) !== column.non_null_count
  )
    return [];
  return [...parts, part("Null", column.null_count, "text-worse")];
}

export function profileComposition(column: ProfileColumn): CompositionPart[] {
  const role = column.classification?.role;
  if (role === "category") {
    const frequencies = column.category_frequencies;
    if (!frequencies) return [];
    return [
      ...frequencies.buckets
        .toSorted((a, b) => b.count - a.count)
        .map((bucket, index) =>
          part(
            bucket.label ?? `Category ${String(index + 1)} (unnamed)`,
            bucket.count,
            tones[index % tones.length],
          ),
        ),
      ...(frequencies.other_count
        ? [
            part(
              "Other values (combined)",
              frequencies.other_count,
              "text-input",
            ),
          ]
        : []),
      part("Null (missing)", column.null_count, "text-worse"),
    ];
  }
  if (role === "boolean")
    return measuredParts(column, ["true_count", "false_count"]);
  if (role === "integer" || role === "decimal" || role === "float")
    return measuredParts(
      column,
      role === "float" || (column.metrics?.non_finite_count ?? 0) > 0
        ? ["negative_count", "zero_count", "positive_count", "non_finite_count"]
        : ["negative_count", "zero_count", "positive_count"],
    );
  if (role === "text" || role === "structured_text")
    return measuredParts(column, [
      "blank_count",
      "length_1_to_8_count",
      "length_9_to_32_count",
      "length_33_to_128_count",
      "length_over_128_count",
    ]);
  if (role === "identifier") {
    const once = column.metrics?.unique_key_count;
    if (once === undefined) return [];
    return [
      part("Rows with a unique key", once),
      part(
        "Rows with a repeated key",
        column.non_null_count - once,
        "text-input",
      ),
      part("Missing keys", column.null_count, "text-worse"),
    ];
  }
  if (role === "date" || role === "timestamp") {
    return [
      part("Present", column.non_null_count),
      part("Null", column.null_count, "text-worse"),
    ];
  }
  if (column.statistics_suppressed) return [];
  return [
    part("Distinct values", column.distinct_count),
    part(
      "Additional occurrences",
      column.non_null_count - column.distinct_count,
      "text-input",
    ),
    part("Null", column.null_count, "text-worse"),
  ];
}

type Statistic = { label: string; value: string; detail?: string };

function StatisticRows({ rows }: { rows: Statistic[] }) {
  return (
    <dl className="divide-y divide-border">
      {rows.map(({ label, value, detail }) => (
        <div
          key={label}
          className="flex items-start justify-between gap-4 py-2"
        >
          <dt>{label}</dt>
          <dd className="min-w-0 text-right break-words tabular-nums">
            {value}
            {detail && <div className="text-meta text-ink-muted">{detail}</div>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Summary({ title, rows }: { title: string; rows: Statistic[] }) {
  return (
    <section aria-label={title} className="mt-4">
      <h3 className="section-title">{title}</h3>
      <StatisticRows rows={rows} />
    </section>
  );
}

function countStat(label: string, count: number, total?: number): Statistic {
  return {
    label,
    value: count.toLocaleString(),
    detail: total ? percentFormat.format(count / total) : undefined,
  };
}

function optionalCount(
  label: string,
  count: number | undefined,
  total?: number,
) {
  return count === undefined ? [] : [countStat(label, count, total)];
}

function NotCaptured({
  column,
  text,
}: {
  column: ProfileColumn;
  text: string;
}) {
  return column.statistics_suppressed ? null : (
    <p className="mt-2 text-ink-muted">{text}</p>
  );
}

function NumericDetails({ column }: { column: ProfileColumn }) {
  const distribution = column.numeric_distribution;
  if (!distribution)
    return (
      <NotCaptured
        column={column}
        text="No numeric range or histogram was captured in this profile."
      />
    );
  const { min, p25, median, p75, max, buckets } = distribution;
  const total = buckets.reduce((sum, item) => sum + item.count, 0);
  return (
    <>
      <Summary
        title="Numeric summary"
        rows={[
          { label: "Minimum", value: min },
          { label: "25th percentile", value: p25 },
          { label: "Median", value: median },
          { label: "75th percentile", value: p75 },
          { label: "Maximum", value: max },
        ]}
      />
      <section aria-label="Value distribution" className="mt-4">
        <h3 className="section-title">Value distribution</h3>
        <p className="mb-2 text-meta text-ink-muted">
          Quantile buckets · Share of finite values. Each range includes its
          upper bound.
        </p>
        <FrequencyBars
          total={total}
          label="Value distribution"
          bucketHeading="Range"
          buckets={buckets.map(({ upper, count }, index) => {
            const previous = buckets[index - 1]?.upper;
            let lower = previous ?? min;
            if (
              previous !== undefined &&
              column.classification?.role === "integer" &&
              /^-?\d+$/u.test(previous)
            )
              lower = (BigInt(previous) + 1n).toString();
            else if (previous !== undefined) lower = "Over " + previous;
            return {
              label: lower === upper ? upper : lower + " to " + upper,
              count,
            };
          })}
        />
      </section>
    </>
  );
}

function readableTime(value: string) {
  return value.replace("T", " ").replace(/Z$/u, " UTC");
}

function TemporalDetails({
  column,
  count,
}: {
  column: ProfileColumn;
  count: number;
}) {
  const distribution = column.temporal_distribution;
  const future = column.metrics?.future_count;
  const rows = [
    ...(distribution
      ? [
          { label: "Earliest", value: readableTime(distribution.min) },
          { label: "Latest", value: readableTime(distribution.max) },
        ]
      : []),
    ...optionalCount("Future at capture", future, count),
    ...optionalCount("Non-finite", column.metrics?.non_finite_count, count),
    countStat("Null", column.null_count, count),
  ];
  return (
    <>
      <Summary title="Time coverage" rows={rows} />
      {distribution ? (
        <section aria-label="Time distribution" className="mt-4">
          <h3 className="section-title">Time distribution</h3>
          <p className="mb-2 text-meta text-ink-muted">
            By {distribution.grain} · Share of dated values
          </p>
          <FrequencyBars
            label="Time distribution"
            bucketHeading="Period starting"
            total={distribution.buckets.reduce(
              (sum, item) => sum + item.count,
              0,
            )}
            buckets={distribution.buckets.map(({ start, count }) => ({
              label:
                distribution.grain === "hour"
                  ? readableTime(start)
                  : (start.split("T")[0] ?? start),
              count,
            }))}
          />
        </section>
      ) : (
        <NotCaptured
          column={column}
          text="No time range or time buckets were captured in this profile."
        />
      )}
    </>
  );
}

function TextDetails({ column }: { column: ProfileColumn }) {
  const metrics = column.metrics;
  if (!metrics) return null;
  const match = metrics.format_match_count;
  const nonNull = column.non_null_count;
  const format =
    column.classification?.reason === "code_shape"
      ? "Code pattern matches"
      : column.classification?.reason === "structured_shape"
        ? "Email pattern matches"
        : "Format matches";
  const rows = [
    ...optionalCount("Whitespace only", metrics.whitespace_count, nonNull),
    ...optionalCount("Multiple words", metrics.multiword_count, nonNull),
    ...optionalCount(format, match, nonNull),
    ...optionalCount(
      "Outside the inferred format",
      match === undefined ? undefined : nonNull - match,
      nonNull,
    ),
  ];
  return rows.length ? (
    <Summary title="Text quality · Share of non-null values" rows={rows} />
  ) : null;
}

function IdentifierDetails({ column }: { column: ProfileColumn }) {
  const metrics = column.metrics;
  const nonNull = column.non_null_count;
  const match = metrics?.format_match_count;
  return (
    <>
      <Summary
        title="Key quality"
        rows={[
          countStat("Distinct keys", column.distinct_count),
          ...optionalCount(
            "Repeated distinct keys",
            metrics?.duplicate_key_count,
          ),
          countStat("Excess rows", nonNull - column.distinct_count),
          ...optionalCount("Matching the inferred format", match, nonNull),
        ]}
      />
      {metrics?.unique_key_count === undefined && (
        <NotCaptured
          column={column}
          text="No key multiplicity distribution was captured in this profile."
        />
      )}
    </>
  );
}

export function ProfileDetails({
  column,
  count,
}: {
  column: ProfileColumn;
  count: number;
}) {
  if (count === 0) return null;
  switch (column.classification?.role) {
    case "integer":
    case "decimal":
    case "float":
      return <NumericDetails column={column} />;
    case "date":
    case "timestamp":
      return <TemporalDetails column={column} count={count} />;
    case "text":
    case "structured_text":
      return <TextDetails column={column} />;
    case "identifier":
      return <IdentifierDetails column={column} />;
    default:
      return null;
  }
}
