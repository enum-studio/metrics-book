import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import type { Says } from "../shell/states";
import type { Page } from "./data";
import {
  placedSections,
  type ExportFormat,
  type PlacedSection,
} from "./export-formats";
import type { PageFilters } from "./filters";

/** What the blocks of a page with a statement say of themselves, by their place: `<section>.<block>`. */
export type BlockReports = {
  said: ReadonlyMap<symbol, { place: string; says: Says }>;
  /** Takes a block's word, and returns how to take it back. */
  say: (place: string, says: Says) => () => void;
};

/** The reports of a page's blocks; null where the page does not leave sections out. */
export function useBlockReports(active: boolean): BlockReports | null {
  const [said, setSaid] = useState<BlockReports["said"]>(new Map());
  const say = useCallback((place: string, says: Says) => {
    const word = Symbol(place);
    setSaid((previous) => new Map(previous).set(word, { place, says }));
    return () => {
      setSaid((previous) => {
        const next = new Map(previous);
        next.delete(word);
        return next;
      });
    };
  }, []);
  return useMemo(() => (active ? { said, say } : null), [active, said, say]);
}

/** Whether the page, in this format, holds a statement: it is one entity's report. */
export const isStatement = (page: Page, format?: ExportFormat) =>
  placedSections(page, format).some((section) =>
    section.blocks.some(({ block }) => "statement" in block),
  );

/**
 * Whether a filter other than the dates narrows the page, so an empty section
 * may hold something without it. A filter the page needs is what the page is
 * about, as an entity is, and does not count.
 */
export function narrowedByFilter(page: Page, filters: PageFilters): boolean {
  const needed = new Set(
    page.filter_definitions?.flatMap((filter) =>
      filter.needed === undefined ? [] : [filter.name],
    ),
  );
  return Object.entries(filters.dimensions).some(
    ([name, values]) => values.length > 0 && !needed.has(name),
  );
}

/**
 * What a section has to show. It is empty only when every block in it says it
 * read nothing. A block that failed, was refused or holds a withheld value
 * says nothing, so its section is drawn.
 */
function sectionState(
  { index, blocks }: PlacedSection,
  reports: BlockReports,
): Says | "drawn" {
  const words = [...reports.said.values()];
  const states = blocks.map((block) => {
    const place = `${String(index)}.${String(block.index)}`;
    const says = words.flatMap((word) =>
      word.place === place ? [word.says] : [],
    );
    return says.includes("waiting") ? "waiting" : (says[0] ?? "drawn");
  });
  if (states.length === 0 || states.includes("drawn")) return "drawn";
  return states.includes("waiting") ? "waiting" : "empty";
}

/** The sections of a page that take no room, each by its index in the page's file. */
export type SectionsLeft = {
  /** Read nothing: left out, and named under the last section. */
  empty: ReadonlySet<number>;
  /** Not drawn yet, because a section above them still reads. */
  held: ReadonlySet<number>;
  /** The page still reads for what it was asked, so what is left out may change. */
  reading: boolean;
};

const NONE: ReadonlySet<number> = new Set();
const SHOWN: SectionsLeft = { empty: NONE, held: NONE, reading: false };

/**
 * Which sections a page with a statement leaves out: those in which every block
 * read nothing. The screen keeps one while a filter is set, as the reader may
 * clear it; the PDF leaves out whatever has nothing to print.
 *
 * On the screen nothing moves while the page reads. The first time, sections
 * appear from the top, each once those above it have answered, so the page
 * only grows. After that, as on a change of dates, the page keeps the sections
 * it has until every block has answered, and then changes once. A section
 * without a title stays, since the closing line could not name it.
 */
export function useSectionsLeft({
  sections,
  reports,
  narrowed,
  asked,
  paper,
}: {
  sections: readonly PlacedSection[];
  reports: BlockReports | null;
  narrowed: boolean;
  /** What the blocks were asked for: a new one is decided again. */
  asked: string;
  /** Drawn as a printed document, which prints once everything has answered. */
  paper: boolean;
}): SectionsLeft {
  // The blocks speak in layout effects, before this one: until it has run for
  // this question, what they said answers the last one.
  const [heard, setHeard] = useState<string>();
  // What was left out once every block had answered, and what they were asked.
  const [decided, setDecided] = useState<{ asked: string; empty: string }>();
  useLayoutEffect(() => {
    setHeard(asked);
  }, [asked]);
  if (reports === null) return SHOWN;
  const states = sections.map((section) => sectionState(section, reports));
  const emptyAt = (at: number) =>
    states[at] === "empty" &&
    (paper || (!narrowed && Boolean(sections[at]?.title)));
  const indexes = (keep: (at: number) => boolean) =>
    new Set(sections.flatMap(({ index }, at) => (keep(at) ? [index] : [])));
  if (paper) return { ...SHOWN, empty: indexes(emptyAt) };
  const waiting = heard !== asked ? 0 : states.indexOf("waiting");
  if (waiting === -1) {
    const empty = indexes(emptyAt);
    const now = [...empty].join();
    if (now !== decided?.empty || asked !== decided.asked)
      setDecided({ asked, empty: now });
    return { ...SHOWN, empty };
  }
  if (decided !== undefined) {
    const kept = new Set(decided.empty.split(","));
    return {
      empty: indexes((at) => kept.has(String(sections[at]?.index))),
      held: NONE,
      // A block that reads more for the same question, as another split or an
      // unfolded tile, leaves the closing line where it is.
      reading: asked !== decided.asked,
    };
  }
  // Nothing is left out under a filter, so there is nothing to wait for.
  if (narrowed) return SHOWN;
  return {
    empty: indexes((at) => at < waiting && emptyAt(at)),
    held: indexes((at) => at >= waiting),
    reading: true,
  };
}
