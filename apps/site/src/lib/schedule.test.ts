import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { nextPages } from "./articles";
import {
  isLive,
  MANY_POSTS,
  MAX_DAYS_AHEAD,
  readSchedule,
  refusalText,
  siteDay,
} from "./schedule";

const src = fileURLToPath(new URL("..", import.meta.url));
const state = fileURLToPath(
  new URL("../../../../.metrics_book/state/", import.meta.url),
);
mkdirSync(state, { recursive: true });
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

/** A src/content with these files, each with this `published` line. */
function content(files: Record<string, string>): string {
  const folder = mkdtempSync(join(state, "schedule-"));
  folders.push(folder);
  for (const kind of ["blog", "glossary"]) mkdirSync(join(folder, kind));
  for (const [file, published] of Object.entries(files))
    writeFileSync(
      join(folder, `${file}.mdx`),
      `---\nheadline: "A post"\nterm: A word\n${published}\n---\n\npublished: 2020-01-01\n`,
    );
  return folder;
}

describe("the site's day", () => {
  const night = new Date("2027-01-05T23:59:59Z");

  it("is today in UTC, or the day the environment names", () => {
    expect(siteDay("", night)).toBe("2027-01-05");
    expect(siteDay("2027-02-28", night)).toBe("2027-02-28");
  });

  it.each(["tomorrow", "2027-1-5", "2027-02-30", "2027-01-05T06:00"])(
    "refuses %s",
    (day) => {
      expect(() => siteDay(day, night)).toThrow(`MB_SITE_DAY is "${day}"`);
    },
  );

  it("shows a page from its own day on", () => {
    const published = new Date("2027-01-05");
    expect(isLive(published, "2027-01-04")).toBe(false);
    expect(isLive(published, "2027-01-05")).toBe(true);
    expect(isLive(published, "2027-01-06")).toBe(true);
  });
});

it("is read in one place, so no page can show a post too early", () => {
  const readers = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(astro|ts)$/.test(file) && !file.endsWith(".test.ts"))
    .filter((file) =>
      /getCollection\(\s*["'](blog|glossary)|getEntry|getEntries/.test(
        readFileSync(join(src, file), "utf8"),
      ),
    );
  expect(readers).toEqual([join("lib", "live.ts")]);
});

describe("the pages to read next", () => {
  const published = new Date("2027-01-05");
  const entries = {
    compare: [
      { id: "tableau", data: { eyebrow: "Tableau", note: "Side by side" } },
    ],
    blog: [
      {
        id: "a",
        data: {
          topic: "Metrics" as const,
          headline: "A",
          lede: "a",
          published,
        },
      },
    ],
    glossary: [{ id: "b", data: { term: "B", answer: "b", published } }],
  };
  const related = ["blog/a", "compare/tableau", "glossary/b"];
  const shown = (day: string) =>
    nextPages(related, entries, day).map((page) => page.href);

  it("leave out a page until its day", () => {
    expect(shown("2027-01-04")).toEqual(["/compare/tableau/"]);
    expect(shown("2027-01-05")).toEqual([
      "/blog/a/",
      "/compare/tableau/",
      "/glossary/b/",
    ]);
  });

  it("refuse a page that does not exist", () => {
    expect(() => nextPages(["blog/c"], entries, "2027-01-05")).toThrow(
      "No page blog/c to read next.",
    );
  });
});

describe("the schedule", () => {
  it("lists what goes live on each day to come, and the next free day", () => {
    const folder = content({
      "blog/old": "published: 2027-01-04",
      "blog/today": "published: 2027-01-05",
      "glossary/word": "published: 2027-01-08",
      "blog/late": "published: 2027-01-08",
      "blog/soon": "published: 2027-01-06",
    });
    const { days, next_free_day, refusals } = readSchedule(
      folder,
      "2027-01-05",
    );
    expect(refusals).toEqual([]);
    expect(next_free_day).toBe("2027-01-07");
    expect(days.map(({ day }) => day)).toEqual(["2027-01-06", "2027-01-08"]);
    expect(days[1]?.posts).toEqual([
      {
        path: "/blog/late/",
        title: "A post",
        file: "src/content/blog/late.mdx",
      },
    ]);
    expect(days[1]?.words.map(({ title }) => title)).toEqual(["A word"]);
  });

  it("marks a day with too many posts, and counts no words", () => {
    const many = (folder: string, day: string) =>
      Object.fromEntries(
        Array.from({ length: MANY_POSTS + 1 }, (_, i) => [
          `${folder}/${folder}-${String(i)}`,
          `published: ${day}`,
        ]),
      );
    const folder = content({
      ...many("blog", "2027-01-06"),
      ...many("glossary", "2027-01-07"),
    });
    const { days } = readSchedule(folder, "2027-01-05");
    expect(days.map(({ crowded }) => crowded)).toEqual([true, false]);
  });

  it("refuses a day that is missing, not a day or too far ahead", () => {
    const last = new Date(Date.parse("2027-01-05") + MAX_DAYS_AHEAD * 864e5);
    const lastDay = last.toISOString().slice(0, 10);
    const folder = content({
      "blog/a": "",
      "blog/b": 'published: "2027-13-01"',
      "blog/c": "published: 2028-01-05",
      "blog/d": `published: ${lastDay}`,
      // The build reads a quoted day as text, not as a day.
      "blog/e": 'published: "2027-01-08"',
      "blog/f": "published: 2027-01-06 # hold",
    });
    const { days, last_day, refusals } = readSchedule(folder, "2027-01-05");
    expect(last_day).toBe(lastDay);
    expect(days.map(({ day }) => day)).toEqual([lastDay]);
    expect(refusals.map(({ code, value }) => [code, value])).toEqual([
      ["published_missing", null],
      ["published_invalid", '"2027-13-01"'],
      ["published_too_far", "2028-01-05"],
      ["published_invalid", '"2027-01-08"'],
      ["published_invalid", "2027-01-06 # hold"],
    ]);
    // Today would publish at the next deploy.
    for (const { suggestion } of refusals)
      expect(suggestion).not.toContain("2027-01-05");
    expect(refusals[0]?.suggestion).toBe(
      "Add the line published: YYYY-MM-DD, such as 2027-01-06, the next free day.",
    );
    expect(refusalText(refusals)).toContain(
      `src/content/blog/c.mdx: published is 2028-01-05.`,
    );
  });
});
