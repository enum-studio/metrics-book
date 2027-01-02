import { glob } from "astro/loaders";
import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { SOURCES, type SourceKey } from "./lib/sources";
import { SHELVES, TOPICS } from "./lib/articles";
import { FILMS, type FilmName } from "./lib/films";

const cites = z.array(
  z.enum(SOURCES.map((s) => s.key) as [SourceKey, ...SourceKey[]]),
);
/** Other pages to read next, such as "compare/tableau" or "glossary/net-sales". */
const related = z.array(
  z.string().regex(/^(compare|blog|glossary)\/[a-z0-9-]+$/),
);
// What a search result shows: a longer title or description is cut off there.
const title = z.string().max(75);
const description = z.string().min(70).max(200);
/** The release a piece of news came in, such as 0.10.0. */
const release = z.string().regex(/^\d+\.\d+\.\d+$/);

// One MDX file is one page. The fields below are the parts every page of its
// kind has, in the page's order; the text under them is the rest. A missing or
// misspelled field fails the build. Cells and answers may hold inline HTML.
export const collections = {
  compare: defineCollection({
    loader: glob({ base: "./src/content/compare", pattern: "*.mdx" }),
    schema: z.strictObject({
      title,
      description,
      /** The other side's name, over its column. */
      rival: z.string(),
      /** Its place on /compare/ and the one line under its name there. */
      order: z.number().int().positive(),
      note: z.string(),
      eyebrow: z.string(),
      headline: z.string(),
      lede: z.string(),
      /** The day every fact about the other side was read on its own pages. */
      read: z.date(),
      price: z.strictObject({
        title: z.string(),
        rival: z.strictObject({ name: z.string(), usd: z.number() }),
        us: z.strictObject({ name: z.string(), usd: z.number() }),
        note: z.string(),
        cites,
      }),
      fit: z.strictObject({
        us: z.array(z.string()).min(2),
        them: z.strictObject({
          title: z.string(),
          items: z.array(z.string()).min(2),
        }),
      }),
      table: z.strictObject({
        title: z.string(),
        intro: z.string(),
        groups: z.array(
          z.strictObject({
            name: z.string(),
            rows: z.array(
              z.strictObject({
                part: z.string(),
                us: z.string(),
                them: z.string(),
              }),
            ),
          }),
        ),
      }),
      faq: z.array(z.strictObject({ q: z.string(), a: z.string() })).min(3),
      /** Whose trademarks the page names. */
      trademark: z.string(),
      related,
    }),
  }),
  blog: defineCollection({
    loader: glob({ base: "./src/content/blog", pattern: "*.mdx" }),
    schema: z.strictObject({
      title,
      description,
      headline: z.string(),
      // One plain sentence under the headline: what the reader gets.
      lede: z.string(),
      topic: z.enum(TOPICS),
      /** One of the pictures on top of /blog/: the newest is the wide one, the next three are cards. */
      featured: z.boolean().default(false),
      /** The day the page goes live (src/lib/schedule.ts). */
      published: z.date(),
      updated: z.date().optional(),
      related,
    }),
  }),
  // One month of product news. The page's parts and the words' rules are in
  // docs/agents/site-page-types.md; only what a release already has goes in.
  news: defineCollection({
    loader: glob({ base: "./src/content/news", pattern: "*.yml" }),
    schema: z.strictObject({
      title,
      description,
      /** "December 2026" */
      month: z.string(),
      headline: z.string(),
      lede: z.string(),
      /** The capture of the demo under the headline, from public/shots/. */
      lead: z.strictObject({ shot: z.string(), alt: z.string() }),
      posted: z.date(),
      features: z
        .array(
          z.strictObject({
            id: z.string().regex(/^[a-z]+$/),
            /** Its name in the row of links under the headline. */
            nav: z.string().max(18),
            title: z.tuple([z.string(), z.string()]),
            text: z.string().max(200),
            release,
            show: z.union([
              z.strictObject({
                film: z.enum(Object.keys(FILMS) as [FilmName, ...FilmName[]]),
                title: z.string(),
              }),
              z.strictObject({ shot: z.string(), alt: z.string() }),
              /** A picture of its own in public/news/<month>/. */
              z.strictObject({ picture: z.string(), alt: z.string() }),
              /** A drawing NewsShow.astro knows. */
              z.strictObject({ drawing: z.enum(["bigquery"]) }),
            ]),
            points: z
              .array(
                z.strictObject({
                  title: z.string(),
                  text: z.string().max(170),
                }),
              )
              .min(2)
              .max(4),
            link: z.strictObject({ label: z.string(), href: z.string() }),
          }),
        )
        .min(2)
        .max(5),
      more: z
        .array(
          z.strictObject({
            title: z.string(),
            text: z.string().max(170),
            release,
            href: z.string(),
          }),
        )
        .min(3)
        .max(6),
      /** What somebody who upgrades has to know, when a release needs it. */
      upgrade: z
        .strictObject({
          text: z.string(),
          items: z.array(z.strictObject({ release, text: z.string() })).min(1),
        })
        .optional(),
    }),
  }),
  glossary: defineCollection({
    loader: glob({ base: "./src/content/glossary", pattern: "*.mdx" }),
    schema: z.strictObject({
      title,
      description,
      /** The word itself, as the index lists it. */
      term: z.string().max(40),
      shelf: z.enum(SHELVES),
      /** The day the page goes live (src/lib/schedule.ts). */
      published: z.date(),
      /** The answer in one or two sentences, which many agents read alone. */
      answer: z.string().max(260),
      /** Other names people search for. */
      also: z.array(z.string()).default([]),
      /** The sample shop's own metric, as dataset.metric. The page links its definition in the demo. */
      metric: z
        .string()
        .regex(/^ecommerce_[a-z]+\.[a-z0-9_]+$/)
        .optional(),
      formula: z.string().optional(),
      /** The sum with real figures from the demo, the result last. */
      example: z
        .strictObject({
          title: z.string(),
          rows: z.array(z.tuple([z.string(), z.string()])).min(2),
          note: z.string(),
        })
        .optional(),
      /** Terms people take for this one, and the difference. */
      mixed: z
        .array(
          z.strictObject({
            term: z.string(),
            /** Its page here, when it has one. */
            page: z.string().optional(),
            text: z.string(),
          }),
        )
        .default([]),
      related,
    }),
  }),
};
