import { describe, expect, it, vi } from "vitest";
import type { CatalogPage, PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import type { QueryInput, QueryService } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import {
  createNameSearch,
  namesFirst,
  NAMES_MAX,
  plain,
  TEXT_MAX,
  tierFor,
} from "./search-names.js";
import type { SearchAnchor } from "./search-shapes.js";
import { ServiceError } from "./service-error.js";
import type { ValueNames } from "@metrics-book/charts";

const reader = {
  kind: "person",
  id: "u1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
} satisfies Principal;

const page = (
  path: string,
  dimension: string,
  rest: Partial<CatalogPage> = {},
) =>
  ({
    path,
    title: path,
    parent: null,
    kind: "dashboard",
    parameter: /\[(\w+)\]/u.exec(path)?.[1] ?? null,
    dimension,
    entity_datasets: ["network"],
    entity_label: {
      dimension: `${dimension}_name`,
      dataset: "network",
      datasets: ["network"],
    },
    ...rest,
  }) as unknown as CatalogPage;
const PARTNER = page("partners/[partner]", "partners.partner");
const REPORT = page("partners/report/[partner]", "partners.partner");
const VENUE = page("venues/[venue]", "venues.venue");
const shell = (...paths: string[]) =>
  ({
    shell: { groups: [{ name: "All", pages: paths }] },
    record_types: [],
  }) as unknown as Pick<PageCatalog, "shell" | "record_types">;

type Row = (string | null)[];
type Reply =
  Row[] | Error | { rows: Row[]; unmasked?: string[]; masked?: string[] };
/** A query service that hands its rows through keepRows, as the real one does. */
function search(
  lists: Record<string, Reply>,
  pages: CatalogPage[] = [PARTNER, VENUE],
  menu = shell("partners/[partner]", "venues/[venue]"),
  {
    allowed = true,
    lost,
    who = reader,
    before = () => Promise.resolve(),
    valueNames = {},
  }: {
    allowed?: boolean;
    lost?: Error;
    who?: Principal;
    valueNames?: ValueNames;
    before?: (signal: AbortSignal | undefined) => Promise<void>;
  } = {},
) {
  const asked: string[] = [];
  const handed: Row[][] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const queryPageDataset = async (
    _: Principal,
    input: QueryInput,
    options: {
      responseSignal?: AbortSignal;
      keepRows: (
        fields: string[],
        decided: { unmasked: string[]; masked: string[] } | null,
      ) => (row: Row) => boolean;
    },
  ) => {
    asked.push(input.aql);
    signals.push(options.responseSignal);
    await before(options.responseSignal);
    const reply = Object.entries(lists).find(([field]) =>
      input.aql.includes(field),
    )?.[1];
    if (reply === undefined) throw new Error(`not asked for: ${input.aql}`);
    if (reply instanceof Error) throw reply;
    const {
      rows,
      unmasked = [],
      masked = [],
    } = Array.isArray(reply) ? { rows: reply } : reply;
    const keep = options.keepRows(["entity_key", "entity_name"], {
      unmasked,
      masked,
    });
    handed.push(rows.filter((row) => keep(row)));
    return {};
  };
  const find = createNameSearch(
    menu,
    () =>
      ({
        queryPageDataset,
        readAuditFailure: () => lost,
      }) as unknown as Pick<QueryService, "queryDataset" | "queryPageDataset">,
    {
      take: () =>
        Promise.resolve(allowed ? { allowed } : { allowed, retryAfter: 9 }),
    } as unknown as RateLimiter,
  );
  return {
    asked,
    handed,
    signals,
    find: (query: string, limit = 10, signal?: AbortSignal) =>
      find(who, {
        query,
        visible: pages,
        queryable: new Set(["network"]),
        valueNames,
        limit,
        requestId: "r1",
        signal,
      }),
  };
}
const refused = (
  status: ConstructorParameters<typeof ServiceError>[0],
  code: ConstructorParameters<typeof ServiceError>[1] = "unavailable",
) => new ServiceError(status, code, "no");

describe("how well a name answers", () => {
  it.each([
    ["fitness first", "Fitness First", 0],
    ["FITNESS", "Fitness First", 1],
    ["first", "Fitness First", 2],
    ["first fit", "Fitness First", 3],
    ["ness", "Fitness First", 4],
    ["cafe", "Café del Mar", 1],
    ["b fit", "B-Fit", 0],
    ["o hara", "O’Hara’s", 1],
    ["yoga", "Fitness First", -1],
    ["", "Fitness First", -1],
  ])("%j in %j is tier %i", (query, name, tier) => {
    expect(tierFor(plain(query))(name)).toBe(tier);
  });
});

it("lists the best names first, across pages, each at the page's own address", async () => {
  const { find } = search({
    "partners.partner": [
      ["AE:1", "The Palm Club"],
      ["AE:2", "Palm"],
      ["AE:3", "Palm Studio"],
      ["AE/4", "Napalm"],
      ["AE:5", "Yoga House"],
    ],
    "venues.venue": [["V1", "Palm Beach"]],
  });
  const { anchors, truncated, unsearched } = await find("palm");
  expect(anchors.map(({ id, name, summary }) => [id, name, summary])).toEqual([
    ["entity:partners/AE:2", "Palm", "Partner"],
    ["entity:partners/AE:3", "Palm Studio", "Partner"],
    ["entity:venues/V1", "Palm Beach", "Venue"],
    ["entity:partners/AE:1", "The Palm Club", "Partner"],
    ["entity:partners/AE%2F4", "Napalm", "Partner"],
  ]);
  expect(anchors.map(({ score }) => score)).toEqual(
    anchors.map(({ score }) => score).sort((one, other) => other - one),
  );
  expect({ truncated, unsearched }).toEqual({
    truncated: false,
    unsearched: [],
  });
});

it("tells two of one name apart by their keys, and finds an exact key", async () => {
  const { find } = search(
    {
      "partners.partner": [
        ["AE:1", "Palm"],
        ["QA:1", "Palm"],
        ["QA:2", null],
      ],
    },
    [PARTNER],
  );
  expect((await find("palm")).anchors.map(({ summary }) => summary)).toEqual([
    "Partner · AE:1",
    "Partner · QA:1",
  ]);
  expect((await find("qa:2")).anchors.map(({ name }) => name)).toEqual([
    "QA:2",
  ]);
});

it("finds an entity by another word for its name, and still shows the name", async () => {
  const { find } = search(
    { "partners.partner": [["meta_ads", "meta_ads"]] },
    [PARTNER],
    undefined,
    {
      valueNames: {
        "partners.partner_name": {
          names: { meta_ads: "Meta Ads" },
          also_called: { meta_ads: ["Facebook"] },
        },
      },
    },
  );
  for (const query of ["facebook", "meta"])
    expect((await find(query)).anchors.map(({ name }) => name)).toEqual([
      "Meta Ads",
    ]);
  expect((await find("tiktok")).anchors).toEqual([]);
});

it("hands on only the rows that match, so a long list is never stored", async () => {
  const { find, handed } = search(
    {
      "partners.partner": Array.from({ length: 5000 }, (_, index) => [
        String(index),
        index === 4321 ? "Harbour" : `Club ${String(index)}`,
      ]),
    },
    [PARTNER],
  );
  expect((await find("harbour")).anchors).toHaveLength(1);
  expect(handed).toEqual([[["4321", "Harbour"]]]);
  // However many match, the best is found.
  expect((await find("club 4999")).anchors[0]?.name).toBe("Club 4999");
  await find("club");
  expect(handed.at(-1)).toHaveLength(4999);
});

it("opens the first page of an entity in the menu, and asks its list once", async () => {
  const lists = { "partners.partner": [["AE:1", "Palm"]] };
  const both = [PARTNER, REPORT];
  const first = search(lists, both, shell(REPORT.path, PARTNER.path));
  expect((await first.find("palm")).anchors.map(({ id }) => id)).toEqual([
    "entity:partners/report/AE:1",
  ]);
  expect(first.asked).toHaveLength(1);
  // The reader may not open that one: the other answers.
  const other = search(lists, [PARTNER], shell(REPORT.path, PARTNER.path));
  expect((await other.find("palm")).anchors.map(({ id }) => id)).toEqual([
    "entity:partners/AE:1",
  ]);
});

it.each([
  ["a tag the reader sees in the clear", { unmasked: ["pii"] }],
  ["a tag the reader sees masked", { masked: ["pii"] }],
])("never finds a name behind %s, and does not say so", async (_, tags) => {
  const { find, handed } = search({
    "partners.partner": { rows: [["AE:1", "Palm"]], ...tags },
    "venues.venue": [["V1", "Palm Beach"]],
  });
  const { anchors, unsearched } = await find("palm");
  expect(anchors.map(({ id }) => id)).toEqual(["entity:venues/V1"]);
  expect(unsearched).toEqual([]);
  expect(handed[0]).toEqual([]);
});

it("reads nothing for a page that says search: false, a tab, a guide or no text", async () => {
  const out = search({}, [
    { ...PARTNER, search: false },
    { ...VENUE, parent: "venues" },
    { ...VENUE, kind: "guide" },
  ]);
  expect((await out.find("palm")).anchors).toEqual([]);
  const blank = search({});
  expect((await blank.find(" -- ")).anchors).toEqual([]);
  expect([...out.asked, ...blank.asked]).toEqual([]);
});

it("answers a refused list as one without the name, and tells of one it could not read", async () => {
  const venues = { "venues.venue": [["V1", "Palm Beach"]] };
  for (const [reply, unsearched] of [
    [refused(404), []],
    [refused(403), []],
    [refused(400), []],
    [refused(503), ["Partner"]],
    [refused(429), ["Partner"]],
    [refused(400, "demo_result_too_large"), ["Partner"]],
    [refused(400, "engine_query_failed"), ["Partner"]],
    // A list whose definition no longer compiles was read for nobody.
    [refused(400, "invalid_query"), ["Partner"]],
    [refused(400, "unrelated_dimensions"), ["Partner"]],
    // What a policy tag refuses is hidden, and hidden is missing.
    [refused(403, "masked_field_denied"), []],
    [
      Array.from({ length: NAMES_MAX }, (_, index) => [String(index), "Palm"]),
      ["Partner"],
    ],
  ] as const) {
    const { find } = search({
      "partners.partner": reply,
      ...venues,
    });
    const found = await find("palm");
    expect(found.anchors.map(({ id }) => id)).toEqual(["entity:venues/V1"]);
    expect(found.unsearched).toEqual(unsearched);
  }
  const broken = search({ "partners.partner": new Error("a bug"), ...venues });
  await expect(broken.find("palm")).rejects.toThrow("a bug");
});

it("asks no list for a reader out of tokens, and says what it left", async () => {
  const { find, asked } = search({}, [PARTNER, VENUE], undefined, {
    allowed: false,
  });
  expect(await find("palm")).toEqual({
    anchors: [],
    truncated: false,
    unsearched: ["Partner", "Venue"],
  });
  expect(asked).toEqual([]);
});

it("asks a visitor's lists one after the other and starts none past the demo's deadline", async () => {
  const kinds = "a b c d e f g h i j".split(" ");
  const pages = kinds.map((kind) =>
    page(`${kind}s/[${kind}]`, `lists.${kind}`),
  );
  const lists = Object.fromEntries(
    kinds.map((kind) => [`lists.${kind},`, [[kind, `Palm ${kind}`]]]),
  );
  let now = 0;
  let running = 0;
  let peak = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const seconds = (each: number) => async () => {
    running += 1;
    peak = Math.max(peak, running);
    now += each * 1000;
    await Promise.resolve();
    running -= 1;
  };
  const visitor = { ...reader, kind: "anonymous" } as const;
  const asked = (who: Principal, each: number) =>
    search(lists, pages, shell(...pages.map(({ path }) => path)), {
      who,
      before: seconds(each),
    });
  try {
    expect(ANONYMOUS_LIMITS.deadlineMs).toBe(5000);
    // Ten quick lists all answer, one at a time.
    const quick = await asked(visitor, 0.4).find("palm");
    expect(quick.anchors).toHaveLength(10);
    expect(quick.unsearched).toEqual([]);
    expect(peak).toBe(1);
    // Three slow ones pass the deadline: what they found, and what was left.
    now = 0;
    const slow = asked(visitor, 2);
    const found = await slow.find("palm");
    expect(slow.asked).toHaveLength(3);
    expect(found.anchors.map(({ name }) => name)).toEqual([
      "Palm a",
      "Palm b",
      "Palm c",
    ]);
    expect(found.unsearched).toEqual(["D", "E", "F", "G", "H", "I", "J"]);
    expect(peak).toBe(1);
    // A signed-in reader's go together, however long they take.
    now = 0;
    expect((await asked(reader, 2).find("palm")).unsearched).toEqual([]);
    expect(peak).toBe(10);
  } finally {
    clock.mockRestore();
  }
});

it("stops a visitor's lists when they leave, and lets a signed-in reader's run on", async () => {
  const lists = {
    "partners.partner": [["AE:1", "Palm"]],
    "venues.venue": [["V1", "Palm Beach"]],
  };
  const visitor = { ...reader, kind: "anonymous" } as const;
  const gone = new AbortController();
  const left = search(lists, undefined, undefined, {
    who: visitor,
    before: (signal) => {
      gone.abort();
      // As the engine's client ends a call: with the signal's own error.
      signal?.throwIfAborted();
      return Promise.resolve();
    },
  });
  expect(await left.find("palm", 10, gone.signal)).toEqual({
    anchors: [],
    truncated: false,
    unsearched: ["Partner", "Venue"],
  });
  expect(left.asked).toHaveLength(1);

  // The server ends a dropped connection with a text, not an AbortError, and
  // only that end is expected: a bug is told of though the visitor has left.
  for (const [thrown, ended] of [
    ["Client connection prematurely closed.", true],
    [new DOMException("This operation was aborted", "AbortError"), true],
    [refused(503, "demo_busy"), true],
    [new TypeError("a bug"), false],
  ] as const) {
    const dropped = new AbortController();
    const found = search(lists, undefined, undefined, {
      who: visitor,
      before: () => {
        dropped.abort("Client connection prematurely closed.");
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the reason itself is what an aborted read rejects with
        return Promise.reject(thrown);
      },
    }).find("palm", 10, dropped.signal);
    if (ended) expect((await found).unsearched).toEqual(["Partner", "Venue"]);
    else await expect(found).rejects.toBe(thrown);
  }

  // A list that has answered holds nothing until the request ends.
  const stayed = search(lists, undefined, undefined, { who: visitor });
  const open = new AbortController();
  expect((await stayed.find("palm", 10, open.signal)).anchors).toHaveLength(2);
  expect(stayed.signals.map((signal) => signal?.aborted)).toEqual([true, true]);

  // The app drops a search at every letter: the next one finds the names read.
  const signedIn = search(lists);
  const typed = AbortSignal.abort();
  expect((await signedIn.find("palm", 10, typed)).anchors).toHaveLength(2);
  expect(signedIn.signals).toEqual([undefined, undefined]);
});

it("refuses the search where a list's audit row was lost, whatever the list answered", async () => {
  const lost = new Error("the audit row was not written");
  for (const partners of [[["AE:1", "Palm"]], refused(503)])
    await expect(
      search({ "partners.partner": partners }, [PARTNER], undefined, {
        lost,
      }).find("palm"),
    ).rejects.toBe(lost);
});

it("matches no text longer than a name, so a paste costs no reader the api", async () => {
  const { find, asked } = search({});
  // The ligature is one character, and eighteen once it is plain.
  for (const text of [
    "b ".repeat(4096),
    "x".repeat(TEXT_MAX + 1),
    "\uFDFA".repeat(TEXT_MAX),
  ])
    expect(await find(text)).toEqual({
      anchors: [],
      truncated: false,
      unsearched: [],
    });
  expect(asked).toEqual([]);
  // The longest text that is matched, against the longest list there is.
  const tier = tierFor(plain("b ".repeat(TEXT_MAX / 2)));
  const started = performance.now();
  for (let name = 0; name < NAMES_MAX; name += 1)
    tier(`Harbour Club number ${String(name)}`);
  expect(performance.now() - started).toBeLessThan(1000);
});

it("skips a key that is no part of an address", async () => {
  const { find } = search(
    {
      "partners.partner": [
        ["..", "Palm up"],
        ["a\\b", "Palm back"],
        ["", "Palm none"],
        ["ok", "Palm"],
      ],
    },
    [PARTNER],
  );
  expect((await find("palm")).anchors.map(({ id }) => id)).toEqual([
    "entity:partners/ok",
  ]);
});

describe("names among the other hits", () => {
  const some = (id: string, count: number): SearchAnchor[] =>
    Array.from({ length: count }, (_, index) => ({
      kind: "metric" as const,
      id: `${id}:${String(index)}`,
      name: id,
      summary: "",
      aliases: [],
      score: 1,
      from_template: false,
    }));
  const merged = (
    names: number,
    rest: SearchAnchor[],
    templates = false,
    limit = 10,
  ) => {
    const { anchors, truncated } = namesFirst(
      { anchors: some("name", names), truncated: false },
      { anchors: rest, truncated: false },
      { limit, templates },
    );
    return [
      anchors.map(({ id }) => id.replace(/:\d+$/u, "")).join(" "),
      truncated,
    ];
  };
  const times = (word: string, count: number) =>
    Array<string>(count).fill(word);
  it("come first and take half while others wait, and more where few do", () => {
    expect(merged(10, some("metric", 10))).toEqual([
      [...times("name", 5), ...times("metric", 5)].join(" "),
      true,
    ]);
    expect(merged(10, some("metric", 2))).toEqual([
      [...times("name", 8), ...times("metric", 2)].join(" "),
      true,
    ]);
    expect(merged(1, some("metric", 3))).toEqual([
      "name metric metric metric",
      false,
    ]);
    expect(merged(3, some("metric", 3), false, 1)).toEqual(["name", true]);
  });
  it("leave out the library's templates, unless they are asked for", () => {
    expect(merged(1, some("template:shop", 1))).toEqual(["name", false]);
    expect(merged(0, some("template:shop", 1))).toEqual([
      "template:shop",
      false,
    ]);
    expect(merged(1, some("template:shop", 1), true)).toEqual([
      "name template:shop",
      false,
    ]);
  });
});
