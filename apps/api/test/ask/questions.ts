// The questions a run asks and what a right answer to each is.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { loadPageCatalog } from "../../src/access/page-catalog.js";

export type Expected = {
  id: string;
  question: string;
  /** What kinds of answer are right: found, made or none. */
  outcomes: string[];
  /** One of these metrics must be in the answer. */
  metrics?: string[];
  /** One field name from each group must split the answer. */
  splits?: string[][];
  /** The accepted periods and comparisons, null for unset. */
  period?: (string | null)[];
  compare?: (string | null)[];
  /** The stored values the typed words name. */
  values?: string[];
  /** Whether "only part of your question" must show; null accepts either. */
  banner?: boolean | null;
  /** A right "found" answer is a block on one of these pages. */
  pages?: string[];
  /** A right "found" answer is one of these blocks, `page section.block` from 1. */
  places?: string[];
  set?: string;
};

type Catalog = ReturnType<typeof loadPageCatalog>;

const json = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

type Keys = { today: string; questions: Expected[] };
type Recorded = {
  questions: {
    question: string;
    answered_by: { page: string; place: string }[];
  }[];
};

/** What a right answer to each of the trial's questions is, from keys.json. */
const keys = () => json(join(import.meta.dirname, "keys.json")) as Keys;

export const today = () => keys().today;

/**
 * The trial's 30 questions, with the blocks finding recorded as answering
 * them, and the questions the sample shop's pages ask.
 */
export function keyedQuestions(pages: Catalog): Expected[] {
  const recorded = (
    json(join(import.meta.dirname, "../search-questions.json")) as Recorded
  ).questions;
  const trial = keys().questions.map((each, at) => {
    const found = recorded.find((one) => one.question === each.question);
    if (found === undefined)
      throw new Error(`no recorded blocks for ${each.question}`);
    return {
      ...each,
      id: `trial ${String(at + 1)}`,
      set: found.answered_by.length > 0 ? "has a block" : "has none",
      places: found.answered_by.map(({ page, place }) => `${page} ${place}`),
    };
  });
  const asked = pages.pages
    .filter(
      (page) =>
        page.kind !== "guide" &&
        page.search !== false &&
        page.parameter === null,
    )
    .flatMap((page) =>
      (page.about ?? [])
        .flat()
        .filter(({ section }) => section === "question")
        .map(({ text }) => ({ text, page: page.path })),
    );
  return [
    ...trial,
    ...asked.map(({ text, page }, at) => ({
      id: `page ${String(at + 1)}`,
      set: "page question",
      question: text,
      outcomes: ["found"],
      pages: [page],
      period: [null],
      compare: [null],
      banner: false,
    })),
  ];
}

/** A file of questions to run: a JSON list of `{"id", "q"}`. */
export function askedQuestions(
  file: string,
): { id: string; question: string }[] {
  const list = json(file);
  if (!Array.isArray(list)) throw new Error(`${file} is not a JSON list`);
  return list.map((each: unknown, at) => {
    const { id, q } = (each ?? {}) as { id?: unknown; q?: unknown };
    if (typeof q !== "string" || q === "")
      throw new Error(`question ${String(at + 1)} of ${file} has no "q"`);
    if (typeof id !== "string" && typeof id !== "number")
      throw new Error(`question ${String(at + 1)} of ${file} has no "id"`);
    return { id: String(id), question: q };
  });
}
