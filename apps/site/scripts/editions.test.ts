import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { deadLinks, editionMap, keepChanges } from "./editions.mjs";

const state = fileURLToPath(
  new URL("../../../.metrics_book/state/", import.meta.url),
);
fs.mkdirSync(state, { recursive: true });
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    fs.rmSync(folder, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
  const made = fs.mkdtempSync(join(state, "editions-"));
  folders.push(made);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(made, file)), { recursive: true });
    fs.writeFileSync(join(made, file), text);
  }
  return made;
}

describe("nginx's map", () => {
  const TODAY = "/usr/share/nginx/html";
  /** The folder in force at a time: as nginx does, the first pattern that fits. */
  function at(days: string[], time: string): string | undefined {
    const conf = editionMap(days);
    const folders = [...conf.matchAll(/^ {4}"~(.+)" (\S+);$/gm)];
    const found = folders.find(([, pattern = ""]) =>
      new RegExp(pattern).test(`${time}:00+00:00`),
    );
    return found?.[2] ?? /default (\S+);/.exec(conf)?.[1];
  }
  const edition = (day: string) => `/usr/share/nginx/editions/${day}`;
  const days = ["2026-12-31", "2027-01-09"];

  it.each([
    ["the day before", "2026-12-30T12:00", TODAY],
    ["the minute before the hour", "2026-12-31T05:59", TODAY],
    ["the hour", "2026-12-31T06:00", edition("2026-12-31")],
    ["the rest of the day", "2026-12-31T23:59", edition("2026-12-31")],
    ["the next year", "2027-01-01T00:00", edition("2026-12-31")],
    [
      "the minute before the next one",
      "2027-01-09T05:59",
      edition("2026-12-31"),
    ],
    ["the next one", "2027-01-09T06:00", edition("2027-01-09")],
    ["early the day after the last", "2027-01-10T00:00", edition("2027-01-09")],
    ["the month after the last", "2027-02-01T03:00", edition("2027-01-09")],
    ["years after the last", "2030-01-01T00:00", edition("2027-01-09")],
  ])("gives the edition in force on %s", (_, time, expected) => {
    expect(at(days, time)).toBe(expected);
    expect(at(days.toReversed(), time)).toBe(expected);
  });

  it("agrees with the clock on every hour of a year", () => {
    const day = "2027-06-19";
    const start = Date.parse("2027-01-01T00:00Z");
    for (let hour = 0; hour < 365 * 24; hour += 1) {
      const time = new Date(start + hour * 3_600_000).toISOString();
      const expected = time >= `${day}T06` ? edition(day) : TODAY;
      expect(at([day], time.slice(0, 16)), time).toBe(expected);
    }
  });

  it("always gives today's site when nothing is scheduled", () => {
    expect(editionMap([])).not.toContain("~");
    expect(at([], "2027-01-09T06:00")).toBe(TODAY);
  });
});

it("keeps only the files that differ, with the edition's hour as their time", () => {
  const today = folder({ "index.html": "a", "blog/index.html": "one post" });
  const built = folder({
    "index.html": "a",
    "blog/index.html": "two post",
    "blog/b/index.html": "b",
  });
  const edition = join(folder({}), "2027-01-05");
  const day = "2027-01-05";
  expect(keepChanges({ built, today, edition, day }).sort()).toEqual([
    "blog/b/index.html",
    "blog/index.html",
  ]);
  expect(fs.existsSync(join(edition, "index.html"))).toBe(false);
  const file = join(edition, "blog/index.html");
  expect(fs.readFileSync(file, "utf8")).toBe("two post");
  // nginx makes the ETag of the time and the size, and the sizes are equal here.
  expect(fs.statSync(file).mtime.toISOString()).toBe(
    "2027-01-05T06:00:00.000Z",
  );
});

describe("a dead link", () => {
  const goesLive = new Map([["/blog/later/", "2027-01-09"]]);
  const check = (html: string) => {
    const dist = folder({ "docs/cost/index.html": "", "a.png": "" });
    const pages = folder({ "blog/new/index.html": html });
    const site = [pages, dist];
    return deadLinks({ day: "2027-01-05", pages, site, goesLive });
  };

  it("names the page, the link and the day", () => {
    expect(
      check(
        '<a class="x" href="/blog/later/#top">x</a><img src="/b.png"><a href="https://metricsbook.io/blog/no">y</a>',
      ),
    ).toEqual([
      "2027-01-05: /blog/new/ links /blog/later/#top, which goes live on 2027-01-09. Only `related` may name a later page.",
      "2027-01-05: /blog/new/ links /b.png, which is no page or file.",
      "2027-01-05: /blog/new/ links https://metricsbook.io/blog/no, which is no page or file.",
    ]);
  });

  it("is none of today's pages, its own files, other sites or code", () => {
    expect(
      check(
        '<a href="/docs/cost/?a=1&amp;b=2#c">x</a><a href="#top">x</a><a href="../new/">x</a><img src="/a.png">' +
          '<a href="https://example.com/no/">x</a><a href="mailto:a@example.com">x</a>' +
          `<code>&lt;a href="/no/"&gt;</code><script>'<a href="/no/">'</script>`,
      ),
    ).toEqual([]);
  });
});
