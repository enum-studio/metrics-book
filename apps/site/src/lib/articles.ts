// What the comparisons (/compare/), the blog (/blog/) and the glossary
// (/glossary/) share: the topics, the dates and the cards that lead from one
// page to the next.
import type { CollectionEntry } from "astro:content";
import { isLive, siteDay } from "./schedule";

export { isoDay } from "./schedule";

/** The blog's groups, in the order /blog/ shows them. */
export const TOPICS = [
  "Choosing tools",
  "DuckDB and dbt",
  "Metrics",
  "AI agents",
  "Postgres and Node.js",
  "Tests and tools",
] as const;

/** The glossary's groups, in the order /glossary/ shows them. */
export const SHELVES = [
  "Sales",
  "Profit",
  "Marketing",
  "Customers",
  "Stock",
  "BI and data",
] as const;

/** "26 December 2026" */
export const dayText = (date: Date): string =>
  date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export interface NextPage {
  kind: string;
  href: string;
  title: string;
  text: string;
}

/** An entry with the fields a card shows. */
interface Card<
  Kind extends "compare" | "blog" | "glossary",
  Field extends keyof CollectionEntry<Kind>["data"],
> {
  id: string;
  data: Pick<CollectionEntry<Kind>["data"], Field>;
}

interface Entries {
  compare: Card<"compare", "eyebrow" | "note">[];
  blog: Card<"blog", "topic" | "headline" | "lede" | "published">[];
  glossary: Card<"glossary", "term" | "answer" | "published">[];
}

/**
 * The pages a page's `related` names. One scheduled for later is left out until
 * its day; an unknown one fails the build.
 */
export function nextPages(
  related: string[],
  entries: Entries,
  day = siteDay(),
): NextPage[] {
  return related.flatMap((path) => {
    const [folder, id] = path.split("/");
    const post = entries.blog.find((e) => folder === "blog" && e.id === id);
    const word = entries.glossary.find(
      (e) => folder === "glossary" && e.id === id,
    );
    const dated = post ?? word;
    if (dated && !isLive(dated.data.published, day)) return [];
    if (post)
      return {
        kind: post.data.topic,
        href: `/blog/${post.id}/`,
        title: post.data.headline,
        text: post.data.lede,
      };
    const compared = entries.compare.find(
      (e) => folder === "compare" && e.id === id,
    );
    if (compared)
      return {
        kind: "Compare",
        href: `/compare/${compared.id}/`,
        title: compared.data.eyebrow,
        text: compared.data.note,
      };
    if (word)
      return {
        kind: "Glossary",
        href: `/glossary/${word.id}/`,
        title: word.data.term,
        text: word.data.answer,
      };
    throw new Error(`No page ${path} to read next.`);
  });
}

/** JSON-LD for a <script>: no "<" of a text can close the element. */
export const jsonLd = (data: object): string =>
  JSON.stringify({ "@context": "https://schema.org", ...data }).replaceAll(
    "<",
    "\\u003c",
  );
