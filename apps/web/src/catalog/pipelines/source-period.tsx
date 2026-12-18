import { Link, useNavigate } from "@tanstack/react-router";
import { CalendarDays } from "lucide-react";
import type { SourcesState } from "../../url-state";
import { dateIn, dayLabel, readerZone, shiftDate } from "./period";

const CHOICES = [
  { label: "Today", search: {} },
  { label: "Yesterday", search: { period: "yesterday" } },
  { label: "7 days", search: { period: "7d" } },
  { label: "30 days", search: { period: "30d" } },
] as const satisfies readonly { label: string; search: SourcesState }[];

const selected = (state: SourcesState, search: SourcesState) =>
  (state.period ?? "today") === (search.period ?? "today") &&
  state.period !== "day";

/**
 * The period the page looks at, in the address so a link opens the same
 * view: today, yesterday, the last 7 or 30 days, or one picked day. Days are
 * the reader's own calendar days; the timeline names the zone.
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
  const day = state.period === "day" ? state.day : undefined;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <nav aria-label="Period" className="mb-segmented">
        {CHOICES.map(({ label, search }) => (
          <Link
            key={label}
            to="/catalog/data-sources"
            search={search}
            // An address without a period is today's, not the parent of the rest.
            activeOptions={{ exact: true }}
            aria-current={selected(state, search) ? "page" : undefined}
            className="pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:items-center"
          >
            {label}
          </Link>
        ))}
      </nav>
      {/* The browser's own calendar behind a button that says the day. */}
      <label className="day-pick" data-picked={day ? "" : undefined}>
        <CalendarDays size={14} aria-hidden="true" />
        <span aria-hidden="true" className="day-pick-words">
          {day ? dayLabel(day) : "Pick a day"}
        </span>
        <input
          type="date"
          aria-label="Pick a day"
          min={shiftDate(dateIn(now, zone), -400)}
          max={dateIn(now, zone)}
          value={day ?? ""}
          onClick={(event) => {
            try {
              event.currentTarget.showPicker();
            } catch {
              // A browser that opens its calendar only on its own icon.
            }
          }}
          onChange={(event) => {
            const picked = event.target.value;
            void navigate({
              to: "/catalog/data-sources",
              search: picked ? { period: "day", day: picked } : {},
            });
          }}
        />
      </label>
    </div>
  );
}
