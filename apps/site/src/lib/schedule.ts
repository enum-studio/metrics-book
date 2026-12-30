// When a post or a glossary word goes live: on its `published` day. The pages,
// the build (scripts/build.mjs) and the schedule command read it here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The hour, in UTC, at which the server turns to a new day's edition. */
export const SWITCH_HOUR = 6;
/**
 * How many days ahead a page may be scheduled. Each day's edition holds every
 * page that came before it since the build, so the image grows with the square
 * of the days: a page on each of 90 days adds about 250 MB.
 */
export const MAX_DAYS_AHEAD = 90;
/** More posts than this on one day are a pile, not a steady flow. */
export const MANY_POSTS = 5;

/** "2026-12-26" */
export const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

const isDay = (text: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(text) &&
  !Number.isNaN(Date.parse(text)) &&
  isoDay(new Date(text)) === text;

const addDays = (day: string, days: number): string =>
  isoDay(new Date(Date.parse(day) + days * 86_400_000));

/** The day the site is built for: MB_SITE_DAY, or today in UTC. */
export function siteDay(
  day = process.env.MB_SITE_DAY,
  now = new Date(),
): string {
  if (!day) return isoDay(now);
  if (!isDay(day))
    throw new Error(
      `MB_SITE_DAY is "${day}". Write a day such as ${isoDay(now)}.`,
    );
  return day;
}

export const isLive = (published: Date, day = siteDay()): boolean =>
  isoDay(published) <= day;

interface WrittenPage {
  path: string;
  title: string;
  file: string;
}

export interface Refusal {
  code: "published_missing" | "published_invalid" | "published_too_far";
  file: string;
  field: "published";
  value: string | null;
  rule: string;
  suggestion: string;
}

export interface Schedule {
  /** The site's day. A page of this day or before is live. */
  day: string;
  switch_hour_utc: number;
  /** The furthest day a page may name. */
  last_day: string;
  /** The first day to come without a post or a word. */
  next_free_day: string;
  days: {
    day: string;
    posts: WrittenPage[];
    words: WrittenPage[];
    /** More than MANY_POSTS posts. */
    crowded: boolean;
  }[];
  refusals: Refusal[];
}

const field = (head: string, name: string): string | undefined =>
  new RegExp(`^${name}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(head)?.[1];

const unquoted = (text: string): string => text.replace(/^(["'])(.*)\1$/, "$2");

/** The days to come and what goes live on each, from the files in src/content. */
export function readSchedule(content: string, day = siteDay()): Schedule {
  const lastDay = addDays(day, MAX_DAYS_AHEAD);
  const days = new Map<string, Schedule["days"][number]>();
  const refusals: Refusal[] = [];
  for (const [folder, kind, name] of [
    ["blog", "posts", "headline"],
    ["glossary", "words", "term"],
  ] as const) {
    const names = readdirSync(join(content, folder)).filter((file) =>
      file.endsWith(".mdx"),
    );
    for (const mdx of names.sort()) {
      const file = `src/content/${folder}/${mdx}`;
      const head =
        readFileSync(join(content, folder, mdx), "utf8").split("---\n", 2)[1] ??
        "";
      const published = field(head, "published");
      const refuse = (
        code: Refusal["code"],
        rule: string,
        suggestion: string,
      ) => {
        const value = published ?? null;
        const refusal = { code, file, field: "published" as const, value };
        refusals.push({ ...refusal, rule, suggestion });
      };
      if (!published)
        refuse(
          "published_missing",
          "Every post and glossary word names the day it goes live.",
          "Add the line published: YYYY-MM-DD",
        );
      else if (!isDay(published))
        refuse(
          "published_invalid",
          "The day is written year-month-day, without quotes or a time.",
          "Write published: YYYY-MM-DD",
        );
      else if (published > lastDay)
        refuse(
          "published_too_far",
          `A page may be scheduled up to ${String(MAX_DAYS_AHEAD)} days ahead.`,
          `Write ${lastDay} or an earlier day, or add the file later.`,
        );
      else if (published > day) {
        const entry = days.get(published) ?? {
          day: published,
          posts: [],
          words: [],
          crowded: false,
        };
        days.set(published, entry);
        entry[kind].push({
          path: `/${folder}/${mdx.replace(".mdx", "")}/`,
          title: unquoted(field(head, name) ?? mdx),
          file,
        });
        entry.crowded = entry.posts.length > MANY_POSTS;
      }
    }
  }
  let free = addDays(day, 1);
  while (days.has(free)) free = addDays(free, 1);
  return {
    day,
    switch_hour_utc: SWITCH_HOUR,
    last_day: lastDay,
    next_free_day: free,
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    // Never today: an agent that follows the advice would publish at once.
    refusals: refusals.map((refusal) => ({
      ...refusal,
      suggestion: refusal.suggestion.endsWith("YYYY-MM-DD")
        ? `${refusal.suggestion}, such as ${free}, the next free day.`
        : refusal.suggestion,
    })),
  };
}

/** One line for each refusal, for a person or a build's log. */
export const refusalText = (refusals: Refusal[]): string =>
  refusals
    .map(
      ({ code, file, field, value, rule, suggestion }) =>
        `${file}: ${field} is ${value ?? "missing"}. ${rule} ${suggestion} (${code})`,
    )
    .join("\n");
