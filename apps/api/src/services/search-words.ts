import type { Queryable } from "./freshness.js";

// The word stems of the texts search ranks blocks by, kept between searches:
// stemming them is most of what blocks add to a search, and they change only
// when the project does. An entry is one text and its stems, keyed by the exact
// text, one cache a language. It holds no reader, page, result or right:
// whether a reader gets a block is decided on every search, before a word of it
// is asked for here. What a person typed never comes here.

/**
 * The most the cache holds, counted as two bytes a character and a fixed share
 * for each string. The one used longest ago goes first.
 */
export const WORD_CACHE_BYTES = 16 * 1024 * 1024;
const STRING_BYTES = 24;
const ENTRY_BYTES = 64;

/** Postgres makes the stems, so the cache and the ranking cannot disagree. */
const STEMS_SQL = `select word.n::int as n,
       tsvector_to_array(to_tsvector($1::regconfig, word.text)) as stems
  from unnest($2::text[]) with ordinality as word(text, n)`;

export type WordStems = {
  /**
   * The stems of each of these texts. Only those not held are sent, in one
   * statement; where it fails, nothing is answered and nothing is kept.
   */
  of: (
    db: Queryable,
    texts: readonly string[],
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  size: () => { entries: number; bytes: number };
};

export function createWordStems({
  maxBytes = WORD_CACHE_BYTES,
  language = "english",
}: { maxBytes?: number; language?: string } = {}): WordStems {
  // A map keeps its keys in the order they were set: the first was used longest ago.
  const held = new Map<string, { stems: readonly string[]; bytes: number }>();
  let bytes = 0;

  function drop(text: string) {
    bytes -= held.get(text)?.bytes ?? 0;
    held.delete(text);
  }

  function keep(text: string, stems: readonly string[]) {
    const entry = {
      stems,
      bytes: stems.reduce(
        (sum, stem) => sum + STRING_BYTES + 2 * stem.length,
        ENTRY_BYTES + STRING_BYTES + 2 * text.length,
      ),
    };
    // Another search may have kept the same text while this one waited.
    drop(text);
    held.set(text, entry);
    bytes += entry.bytes;
    for (const oldest of held.keys()) {
      if (bytes <= maxBytes) break;
      drop(oldest);
    }
  }

  return {
    async of(db, texts) {
      // The answer is this search's own, so what is dropped meanwhile is not missed.
      const found = new Map<string, readonly string[]>();
      const missing: string[] = [];
      for (const text of new Set(texts)) {
        const entry = held.get(text);
        if (entry === undefined) {
          missing.push(text);
          continue;
        }
        held.delete(text);
        held.set(text, entry);
        found.set(text, entry.stems);
      }
      if (missing.length > 0) {
        const { rows } = await db.query<{ n: number; stems: string[] }>(
          STEMS_SQL,
          [language, missing],
        );
        for (const { n, stems } of rows) {
          const text = missing[n - 1];
          if (text === undefined) continue;
          found.set(text, stems);
          keep(text, stems);
        }
        if (missing.some((text) => !found.has(text)))
          throw new Error("A text of a block was not stemmed");
      }
      return found;
    },
    size: () => ({ entries: held.size, bytes }),
  };
}
