import { Link, useNavigate } from "@tanstack/react-router";
import type { SourcesState } from "../../url-state";
import { dateIn, readerZone, shiftDate, zoneName } from "./period";

const CHOICES = [
  { label: "Today", search: {} },
  { label: "Yesterday", search: { period: "yesterday" } },
  { label: "Last 7 days", search: { period: "7d" } },
  { label: "Last 30 days", search: { period: "30d" } },
] as const satisfies readonly { label: string; search: SourcesState }[];

const selected = (state: SourcesState, search: SourcesState) =>
  (state.period ?? "today") === (search.period ?? "today") &&
  state.period !== "day";

/**
 * The period the page looks at, in the address so a link opens the same
 * view: today, yesterday, the last 7 or 30 days, or one picked day. Days are
 * the reader's own calendar days; the zone is named beside it.
 */
export function PeriodControl({
  state,
  now,
}: {
  state: SourcesState;
  now: number;
}) {
  const navigate = useNavigate();
  const zone = readerZone();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <nav aria-label="Period" className="mb-segmented">
        {CHOICES.map(({ label, search }) => (
          <Link
            key={label}
            to="/catalog/data-sources"
            search={search}
            aria-current={selected(state, search) ? "page" : undefined}
            className="pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:items-center"
          >
            {label}
          </Link>
        ))}
      </nav>
      <label className="inline-flex items-center gap-2 text-meta text-ink-secondary">
        Pick a day
        <input
          type="date"
          className="field"
          min={shiftDate(dateIn(now, zone), -400)}
          max={dateIn(now, zone)}
          value={state.period === "day" ? (state.day ?? "") : ""}
          onChange={(event) => {
            const day = event.target.value;
            void navigate({
              to: "/catalog/data-sources",
              search: day ? { period: "day", day } : {},
            });
          }}
        />
      </label>
      <p className="ms-auto text-meta text-ink-muted">
        Times in {zoneName(zone, now)}
        {zone === "UTC" ? null : (
          <span className="text-ink-muted"> · {zone}</span>
        )}
      </p>
    </div>
  );
}
