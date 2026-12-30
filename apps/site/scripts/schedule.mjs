#!/usr/bin/env node
// What goes live on which day to come. It reads src/content and changes nothing.
import { fileURLToPath } from "node:url";
import {
  MANY_POSTS,
  readSchedule,
  refusalText,
  siteDay,
} from "../src/lib/schedule.ts";

const HELP = `What goes live on which day: the posts and glossary words of each day to come.

  pnpm --filter @metrics-book/site schedule [--json]

A page goes live on the day its file names in \`published\`, at 06:00 UTC. To
schedule one, write that day and merge the file. The list also shows the next
day without a page, and marks a day with more than ${MANY_POSTS} posts.

  --json   The same as JSON. Run pnpm with --silent to get nothing else.
  --help   This text.

It changes nothing. Exit code 0: listed. 1: a file has a day the build refuses.
2: an argument it does not know, or an MB_SITE_DAY that is no day.
`;

const words = process.argv.slice(2);
const json = words.includes("--json");
const unknown = words.find((word) => !["--json", "--help"].includes(word));

/** Why the command can't run as it was called, or nothing. */
function misuse() {
  if (unknown !== undefined)
    return {
      code: "unknown_argument",
      field: "arguments",
      value: unknown,
      rule: "The command takes --json and --help.",
      suggestion: "pnpm --filter @metrics-book/site schedule --json",
    };
  try {
    siteDay();
  } catch {
    return {
      code: "site_day_invalid",
      field: "MB_SITE_DAY",
      value: process.env.MB_SITE_DAY,
      rule: "The site's day is written year-month-day.",
      suggestion: "unset MB_SITE_DAY to use today",
    };
  }
}
const refusal = misuse();

if (refusal) {
  if (json) console.log(JSON.stringify({ ok: false, refusals: [refusal] }));
  else
    console.error(
      `${refusal.value}: ${refusal.rule} Try: ${refusal.suggestion}`,
    );
  process.exitCode = 2;
} else if (words.includes("--help")) {
  console.log(HELP);
} else {
  const content = fileURLToPath(new URL("../src/content", import.meta.url));
  const schedule = readSchedule(content);
  const ok = schedule.refusals.length === 0;
  if (json) console.log(JSON.stringify({ ok, ...schedule }, null, 2));
  else {
    const { day, days, next_free_day, last_day } = schedule;
    console.log(`Today is ${day}. The next free day is ${next_free_day}.`);
    console.log(`A page may be scheduled up to ${last_day}.`);
    if (days.length === 0) console.log("\nNothing is scheduled.");
    for (const { day, posts, words, crowded } of days) {
      console.log(
        `\n${day}${crowded ? `  ${posts.length} posts, more than ${MANY_POSTS}: spread them out` : ""}`,
      );
      for (const page of [...posts, ...words])
        console.log(`  ${page.path}  ${page.title}`);
    }
    if (!ok)
      console.error(`\nThe build refuses:\n${refusalText(schedule.refusals)}`);
  }
  if (!ok) process.exitCode = 1;
}
