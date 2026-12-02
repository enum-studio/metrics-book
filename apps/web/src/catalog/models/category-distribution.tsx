const percent = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 2,
});

type Bucket = { label: string; count: number };

export function FrequencyBars({
  buckets,
  total,
  label,
  bucketHeading = "Value",
}: {
  buckets: Bucket[];
  total: number;
  label: string;
  bucketHeading?: string;
}) {
  return (
    <table className="w-full table-fixed text-ui" aria-label={label}>
      <thead className="text-meta text-ink-muted">
        <tr>
          <th scope="col" className="w-1/3 py-2 text-left font-medium">
            {bucketHeading}
          </th>
          <th scope="col" className="w-1/3">
            <span className="sr-only">Distribution</span>
          </th>
          <th scope="col" className="text-right font-medium">
            Rows
          </th>
          <th scope="col" className="text-right font-medium">
            Share
          </th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border border-t border-border">
        {buckets.map(({ label, count }, index) => (
          <tr key={index}>
            <th
              scope="row"
              className="py-2 pr-3 text-left font-medium wrap-anywhere"
            >
              {label}
            </th>
            <td className="pr-2">
              <svg
                aria-hidden="true"
                viewBox="0 0 100 8"
                preserveAspectRatio="none"
                className="h-2 w-full rounded-sm bg-sunken"
              >
                <rect
                  width={total ? (100 * count) / total : 0}
                  height="8"
                  className="text-accent"
                  fill="currentColor"
                />
              </svg>
            </td>
            <td className="text-right tabular-nums">
              {count.toLocaleString()}
            </td>
            <td className="text-right tabular-nums">
              {total ? percent.format(count / total) : "—"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
