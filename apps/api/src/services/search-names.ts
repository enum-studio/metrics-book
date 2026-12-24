import { sentence, valueName, type ValueNames } from "@metrics-book/charts";
import { keySegment } from "@metrics-book/charts/page-filters";
import { entitiesAql } from "@metrics-book/charts/page-queries";
import { ANONYMOUS_LIMITS } from "../config.js";
import {
  type CatalogPage,
  type PageCatalog,
  validPagePath,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { type EntityParameter, entityParameter } from "./entity-parameter.js";
import {
  openPrepaidRead,
  type PrepaidRead,
  type QueryService,
} from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import type { SearchAnchor } from "./search-shapes.js";
import { ServiceError } from "./service-error.js";

// Finds the entities of a project's entity pages by name: a partner, a store,
// a client. No copy of the names is kept here. Every search lists them as the
// page's own switcher does, through the query service: Cerbos decides it, the
// audit records it, the reader's row rules and masks apply, and the rows come
// from the kept answers, so typing asks the engine nothing
// (docs/decisions/catalog.md, "Search by name").

/** A list this long is not searched by name: anfra's largest JSON page. */
export const NAMES_MAX = 10_000;
/**
 * Failures of the engine, of a limit or of the list's own definition that
 * answer as a bad request. They say nothing about the names, so the reader is
 * told; every other refusal below 500 is the reader's answer, the same as no
 * such name. The search writes the query itself and the typed text is no part
 * of it, so one that does not compile is a definition that no longer does. A
 * policy tag refuses with codes of its own, which stay out of here.
 */
const FAILED = [
  "engine_query_failed",
  "demo_result_too_large",
  "invalid_query",
  "unrelated_dimensions",
];
/** At most this many kinds of entity are searched, the first in the menu. */
export const LISTS_MAX = 10;

/** How well a name answers the text, best first. */
const TIERS = ["exact", "starts", "word", "words", "inside"] as const;

/** Case, accents and punctuation tell no two names apart. */
export const plain = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * A text longer than this is a question or a paste, and nobody's name. The
 * matching runs for every name of every list, so its text stays short, before
 * and after `plain`, which can write one character as eighteen.
 */
export const TEXT_MAX = 200;

/** The other words people use for one stored value, where the project says any. */
export function otherWords(
  names: ValueNames,
  field: string,
  value: string,
): readonly string[] {
  const words = names[field]?.also_called;
  return words !== undefined && Object.hasOwn(words, value)
    ? (words[value] ?? [])
    : [];
}

/**
 * The tier of a name for a text already `plain`, or -1 where it does not hold
 * it. The text is taken apart once, not once per name.
 */
export function tierFor(sought: string): (name: string) => number {
  const parts = [...new Set(sought.split(" "))];
  const several = sought.includes(" ");
  return (name) => {
    const held = plain(name);
    if (sought === "" || held === "") return -1;
    if (held === sought) return TIERS.indexOf("exact");
    if (held.startsWith(sought)) return TIERS.indexOf("starts");
    if (held.includes(` ${sought}`)) return TIERS.indexOf("word");
    if (several) {
      const words = held.split(" ");
      if (parts.every((part) => words.some((word) => word.startsWith(part))))
        return TIERS.indexOf("words");
    }
    return held.includes(sought) ? TIERS.indexOf("inside") : -1;
  };
}

/** The error is the reader leaving, not a fault: the signal's own reason. */
const leftWith = (error: unknown, ends?: AbortSignal) =>
  ends?.aborted === true &&
  (error === ends.reason ||
    (error instanceof Error && error.name === "AbortError"));

type Found = { key: string; name: string; tier: number };
type Listed = { page: CatalogPage; entity: EntityParameter };

/**
 * One page per kind of entity, the first in the menu of those the reader may
 * open, and the pages in no menu last. A page that says `search: false` is
 * left out, as are the tabs, which are their page's.
 */
export function namedPages(
  pages: Pick<PageCatalog, "shell" | "record_types">,
  visible: readonly CatalogPage[],
  queryable: ReadonlySet<string>,
  labels?: readonly string[],
): Listed[] {
  const menu = pages.shell.groups.flatMap((group) =>
    group.pages.flatMap((entry) =>
      typeof entry === "string" ? [entry] : "page" in entry ? [entry.page] : [],
    ),
  );
  const place = ({ path }: CatalogPage) => {
    const at = menu.indexOf(path);
    return at < 0 ? menu.length : at;
  };
  const chosen = new Map<string, Listed>();
  for (const page of visible
    .filter(
      (each) =>
        each.parent === null &&
        each.kind !== "guide" &&
        each.search !== false &&
        (labels === undefined ||
          labels.some((label) => each.labels?.includes(label) === true)),
    )
    .sort((one, other) => place(one) - place(other))) {
    const entity = entityParameter(page, pages.record_types, queryable);
    if (entity?.choices !== undefined && !chosen.has(entity.dimension))
      chosen.set(entity.dimension, { page, entity });
  }
  return [...chosen.values()];
}

export type NameHits = {
  anchors: SearchAnchor[];
  truncated: boolean;
  /** What could not be searched by name: too many, or not read just now. */
  unsearched: string[];
};

export type NameSearch = (
  principal: Principal,
  input: {
    query: string;
    /** The pages the reader may open. */
    visible: readonly CatalogPage[];
    /** The datasets the reader may query. */
    queryable: ReadonlySet<string>;
    valueNames: ValueNames;
    labels?: readonly string[] | undefined;
    limit: number;
    requestId: string;
    /** Ends with the request: a visitor who left frees their admission slot. */
    signal?: AbortSignal | undefined;
  },
) => Promise<NameHits>;

export function createNameSearch(
  pages: Pick<PageCatalog, "shell" | "record_types">,
  /** Asked for on each search: the query service is built after this one. */
  queries: () => Pick<
    QueryService,
    "queryDataset" | "queryPageDataset" | "readAuditFailure"
  >,
  limiter: RateLimiter,
): NameSearch {
  /**
   * The entities of one page whose name or key holds the text; undefined where
   * the list is too long to search. None where a policy tag is on anything the
   * list reads, whoever asks and whatever they may see: a tag marks what points
   * to a person, and no search finds a person by name.
   */
  async function read(
    principal: Principal,
    { entity }: Listed,
    {
      tier,
      text,
      valueNames,
      prepaid,
      requestId,
      signal,
    }: {
      tier: (name: string) => number;
      text: string;
      valueNames: ValueNames;
      prepaid: PrepaidRead;
      requestId: string;
      signal: AbortSignal | undefined;
    },
  ): Promise<Found[] | undefined> {
    const { dataset, label } = entity.choices ?? { dataset: "", label: null };
    const service = queries();
    const found = new Map<string, Found>();
    // Written as the rows arrive, and read once they are all in.
    const seen = { rows: 0, tagged: false };
    const input = {
      dataset,
      // The switcher's own query of the entities.
      aql: entitiesAql(entity.dimension, label),
      limit: NAMES_MAX,
      input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
    };
    const options = {
      prepaid,
      requestId,
      keepRows: (
        fields: readonly string[],
        decided: { unmasked: string[]; masked: string[] } | null,
      ) => {
        seen.tagged =
          decided !== null &&
          decided.unmasked.length + decided.masked.length > 0;
        const keyAt = fields.indexOf("entity_key");
        const nameAt = fields.indexOf("entity_name");
        return (row: readonly (string | boolean | null)[]) => {
          seen.rows += 1;
          const key = row[keyAt];
          if (seen.tagged || typeof key !== "string" || key === "")
            return false;
          const stored = nameAt < 0 ? null : row[nameAt];
          const named = typeof stored === "string" && stored !== "";
          const value = named ? stored : key;
          const field = named && label !== null ? label : entity.dimension;
          const shown = valueName(value, field, valueNames);
          // The best of the name and the other words people use for it
          // (`also_called` in value_names); the hit still reads its name.
          const tiers = [shown, ...otherWords(valueNames, field, value)]
            .map(tier)
            .filter((found) => found >= 0);
          const at =
            key.toLowerCase() === text.toLowerCase()
              ? TIERS.indexOf("exact")
              : tiers.length > 0
                ? Math.min(...tiers)
                : -1;
          const held = found.get(key);
          if (at < 0 || (held !== undefined && held.tier <= at)) return false;
          found.set(key, { key, name: shown, tier: at });
          return true;
        };
      },
    };
    if (service.queryPageDataset === undefined)
      throw new Error("A search by name needs a read that stores no answer");
    // A query given a signal holds its answer until that signal ends, so each
    // list ends its own.
    const read = new AbortController();
    try {
      await service.queryPageDataset(principal, input, {
        ...options,
        ...(signal && {
          responseSignal: AbortSignal.any([signal, read.signal]),
        }),
      });
    } finally {
      read.abort();
    }
    if (seen.tagged) return [];
    return seen.rows >= NAMES_MAX ? undefined : [...found.values()];
  }

  return async (
    principal,
    { query, visible, queryable, valueNames, labels, limit, requestId, signal },
  ) => {
    const text = query.trim();
    const sought = text.length > TEXT_MAX ? "" : plain(text);
    const listed = namedPages(pages, visible, queryable, labels);
    const searched =
      sought === "" || sought.length > TEXT_MAX
        ? []
        : listed.slice(0, LISTS_MAX);
    if (searched.length === 0)
      return { anchors: [], truncated: false, unsearched: [] };
    const unsearched = new Set(listed.slice(LISTS_MAX));
    let prepaid: PrepaidRead;
    try {
      prepaid = await openPrepaidRead(limiter, principal, true);
    } catch (error) {
      // The search has its own token; the rest of it still answers.
      if (!(error instanceof ServiceError)) throw error;
      return {
        anchors: [],
        truncated: false,
        unsearched: listed.map(({ entity }) => sentence(entity.name)),
      };
    }
    const tier = tierFor(sought);
    const look = async (each: Listed, place: number, ends?: AbortSignal) => {
      try {
        const names = await read(principal, each, {
          tier,
          text,
          valueNames,
          prepaid,
          requestId,
          signal: ends,
        });
        if (names === undefined) unsearched.add(each);
        return (names ?? []).map((hit) => ({ ...hit, ...each, place }));
      } catch (error) {
        // The visitor has left: nobody reads what this list would have said.
        if (leftWith(error, ends)) {
          unsearched.add(each);
          return [];
        }
        if (!(error instanceof ServiceError)) throw error;
        // Refused is the reader's answer, the same as no such name; a
        // failure says nothing about the names, so it is told.
        if (
          error.status >= 500 ||
          error.status === 429 ||
          FAILED.includes(error.code)
        )
          unsearched.add(each);
        return [];
      }
    };
    const found: Awaited<ReturnType<typeof look>>[] = [];
    if (principal.kind === "anonymous") {
      // A visitor's lists one after the other, on the request's own admission
      // slot. None starts once the search has run as long as one demo query
      // may, so ten slow lists do not hold the slot for ten deadlines.
      const started = performance.now();
      for (const [place, each] of searched.entries())
        if (
          signal?.aborted !== true &&
          performance.now() - started < ANONYMOUS_LIMITS.deadlineMs
        )
          found.push(await look(each, place, signal));
        else unsearched.add(each);
    } else {
      // A signed-in reader's lists together; every one settles before the
      // search answers or fails. The app drops a search at every letter, so
      // these run on without the signal, and the next letter finds them read.
      const settled = await Promise.allSettled(
        searched.map((each, place) => look(each, place)),
      );
      for (const outcome of settled) {
        if (outcome.status === "rejected") throw outcome.reason;
        found.push(outcome.value);
      }
    }
    // A list whose audit row was lost refuses the search, as it does a page.
    const lost = queries().readAuditFailure?.(prepaid);
    if (lost !== undefined) throw lost;
    const hits = found
      .flat()
      .map((hit) => ({
        ...hit,
        path: hit.page.path.replace(`[${hit.entity.name}]`, () =>
          keySegment(hit.key),
        ),
      }))
      // A key that is no part of an address opens no page.
      .filter(({ path }) => validPagePath(path))
      .sort(
        (one, other) =>
          one.tier - other.tier ||
          one.place - other.place ||
          one.name.localeCompare(other.name) ||
          (one.key < other.key ? -1 : 1),
      );
    // Two entities may share a name; their keys tell them apart.
    const alike = Map.groupBy(
      hits,
      ({ name, place }) => `${String(place)}:${name}`,
    );
    return {
      truncated: hits.length > limit,
      unsearched: listed
        .filter((each) => unsearched.has(each))
        .map(({ entity }) => sentence(entity.name)),
      anchors: hits.slice(0, limit).map((hit) => ({
        kind: "entity" as const,
        id: `entity:${hit.path}`,
        name: hit.name,
        summary: [
          sentence(hit.entity.name),
          ...((alike.get(`${String(hit.place)}:${hit.name}`)?.length ?? 0) > 1
            ? [hit.key]
            : []),
        ]
          .join(" · ")
          .slice(0, 240),
        aliases: [],
        labels: hit.page.labels ?? [],
        // Above any other hit, whose best is just over 1.
        score: 3 - hit.tier / 10,
        from_template: false,
      })),
    };
  };
}

/**
 * Names first, then the rest. The names take at most half the list while other
 * hits wait, so "a" still finds a metric. A library template is offered only
 * when nothing of the project matches, and a name is the project's.
 */
export function namesFirst(
  named: Pick<NameHits, "anchors" | "truncated">,
  rest: { anchors: SearchAnchor[]; truncated: boolean },
  { limit, templates }: { limit: number; templates: boolean },
): { anchors: SearchAnchor[]; truncated: boolean } {
  const own =
    templates || named.anchors.length === 0
      ? rest.anchors
      : rest.anchors.filter(({ id }) => !id.startsWith("template:"));
  const first = named.anchors.slice(
    0,
    Math.max(Math.ceil(limit / 2), limit - own.length),
  );
  const others = own.slice(0, limit - first.length);
  return {
    anchors: [...first, ...others],
    truncated:
      named.truncated ||
      rest.truncated ||
      first.length < named.anchors.length ||
      others.length < own.length,
  };
}
