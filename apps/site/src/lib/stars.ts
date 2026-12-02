// How the front page writes a star count and the date it was read.

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** 2026-12-01 as "1 December 2026". */
export function longDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match)
    throw new Error(
      `${iso} is not a date like 2026-12-01; run scripts/stars.mjs.`,
    );
  const [, year, month, day] = match;
  return `${String(Number(day))} ${MONTHS[Number(month) - 1] ?? ""} ${year}`;
}

/** 138 as "138", 6164 as "6.2k", 43550 as "43.6k". */
export function starCount(stars: number): string {
  if (!Number.isInteger(stars) || stars <= 0)
    throw new Error(
      `${String(stars)} is not a star count; run scripts/stars.mjs.`,
    );
  if (stars < 1000) return String(stars);
  return `${(Math.round(stars / 100) / 10).toFixed(1)}k`;
}
