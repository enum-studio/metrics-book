// The posts and glossary words of the site's day. Every page, list and feed
// reads them here, so a page scheduled for later shows nowhere before its day.
import { getCollection, type CollectionEntry } from "astro:content";
import { nextPages, type NextPage } from "./articles";
import { isLive } from "./schedule";

export const livePosts = async (): Promise<CollectionEntry<"blog">[]> =>
  (await getCollection("blog")).filter((post) => isLive(post.data.published));

export const liveWords = async (): Promise<CollectionEntry<"glossary">[]> =>
  (await getCollection("glossary")).filter((word) =>
    isLive(word.data.published),
  );

/** The cards of a page's `related`. */
export const cards = async (related: string[]): Promise<NextPage[]> =>
  nextPages(related, {
    compare: await getCollection("compare"),
    blog: await getCollection("blog"),
    glossary: await getCollection("glossary"),
  });
