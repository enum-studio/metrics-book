// What the comparisons (/compare/) and the blog (/blog/) share: the topics, the
// order, the dates and the cards that lead from one page to the next.
import type { CollectionEntry } from "astro:content";

export const TOPICS = ["Costs", "Agents", "Internal apps"] as const;

/** "26 December 2026" */
export const dayText = (date: Date): string =>
  date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

/** "2026-12-26" */
export const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

export interface NextPage {
  kind: string;
  href: string;
  title: string;
  text: string;
}

type Entries = {
  compare: CollectionEntry<"compare">[];
  blog: CollectionEntry<"blog">[];
};

/** The pages a page's `related` names. An unknown one fails the build. */
export function nextPages(related: string[], entries: Entries): NextPage[] {
  return related.map((path) => {
    const [folder, id] = path.split("/");
    const post = entries.blog.find((e) => folder === "blog" && e.id === id);
    if (post)
      return {
        kind: post.data.topic,
        href: `/blog/${post.id}/`,
        title: post.data.headline,
        text: post.data.description,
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
    throw new Error(`No page ${path} to read next.`);
  });
}

/** JSON-LD for a <script>: no "<" of a text can close the element. */
export const jsonLd = (data: object): string =>
  JSON.stringify({ "@context": "https://schema.org", ...data }).replaceAll(
    "<",
    "\\u003c",
  );
