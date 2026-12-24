import {
  liveInputDays,
  type MetricDay,
  recordedRun,
} from "./catalog-data-freshness.js";
import { dayBefore, dayIn, type DataDaysReader } from "./clock-days.js";
import { type Queryable, servedRun } from "./freshness.js";
import { ServiceError, unavailable } from "./service-error.js";

/** When the build behind what is served began: nothing it holds was read later. */
const BUILD_BEGAN = `select max(s.started_at) as at from run_step s
  where s.run_id = $1 and s.kind = 'dbt_build' and s.status = 'passed'`;

/** The day most metrics share, the latest of those that tie. */
function commonest(days: Iterable<string>): string | undefined {
  const counts = new Map<string, number>();
  for (const day of days) counts.set(day, (counts.get(day) ?? 0) + 1);
  return [...counts].sort(
    ([one, times], [other, otherTimes]) =>
      otherTimes - times || other.localeCompare(one),
  )[0]?.[0];
}

/**
 * The one place that works out the last complete day of every metric
 * (docs/decisions/pages.md, "A change ends on the last complete day").
 *
 * A day is complete for a metric once every source behind it was read after
 * the day was over in the project's time zone. So a load at noon completes
 * yesterday, never today, and a source that is behind holds the day back. What
 * counts is when a source was last read, with new rows or without
 * (`read_at` in the runner's catalog/freshness.py), and never a frozen one.
 *
 * Every source counts, also one the reader may not see: two readers never get
 * different numbers. Only the day leaves here, for metrics the caller already
 * names to the reader.
 */
export function createDataDays({
  pool,
  timeZone,
  now = () => new Date(),
}: {
  pool: Queryable;
  timeZone: string;
  now?: () => Date;
}): DataDaysReader {
  const today = () => dayIn(now(), timeZone);

  async function known(): Promise<{
    today: string;
    through: string;
    late: ReadonlyMap<string, MetricDay>;
  }> {
    const day = today();
    const yesterday = dayBefore(day);
    const completedBy = (at: Date) => {
      const last = dayBefore(dayIn(at, timeZone));
      return last < yesterday ? last : yesterday;
    };
    const served = await servedRun(pool);
    if (served === null)
      return { today: day, through: yesterday, late: new Map() };
    const [{ rows }, recorded] = await Promise.all([
      pool.query<{ at: Date | null }>(BUILD_BEGAN, [served.run_id]),
      recordedRun(pool, served.run_id),
    ]);
    const began = rows[0]?.at ?? null;
    // A metric no load is on record for, such as one over a seed or a table
    // another tool loads, is as complete as the build that made it.
    const built = began === null ? yesterday : completedBy(began);
    if (recorded === null)
      return { today: day, through: built, late: new Map() };
    const days = await liveInputDays(pool, recorded, (at) =>
      completedBy(new Date(at)),
    );
    const through =
      commonest([...days.values()].map((each) => each.day)) ?? built;
    return {
      today: day,
      through,
      late: new Map([...days].filter(([, own]) => own.day < through)),
    };
  }

  return {
    today,
    async read({ datasets, named = [] }) {
      const { late, ...days } = await known().catch((cause: unknown) => {
        throw cause instanceof ServiceError ? cause : unavailable(cause);
      });
      const own = [...late].flatMap(([name, { day, dataset, hidden }]) =>
        datasets.has(dataset) && (!hidden || named.includes(name))
          ? [[name, day] as const]
          : [],
      );
      return own.length === 0
        ? days
        : { ...days, late: Object.fromEntries(own) };
    },
  };
}
