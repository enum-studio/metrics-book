import type { ValueNames } from "@metrics-book/charts";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogPage } from "../access/page-catalog.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { Logger } from "../log.js";
import type { ReadPool } from "./catalog.js";
import type { GraphNode } from "./catalog-graph.js";
import type { Queryable } from "./freshness.js";
import { openingAsks } from "./block-opens.js";
import { questionsOf } from "./page-about.js";
import { readableFigures, wholeFigures } from "./page-figures.js";
import { visibleSections } from "./pages.js";
import type { DatasetCatalog } from "./query.js";
import type { PageHits } from "./search-pages.js";
import type { SearchAnchor } from "./search-shapes.js";
import type { WordStems } from "./search-words.js";
import { addressKey, blockKind, blockLabel } from "./space-blocks.js";

// Finds the chart or table a page already shows
// (docs/specs/2026-12-23-questions-on-blocks.md, D4 and D5). All of it comes
// from the page's declaration and the definitions: no drawing, script or
// setting of a template is read, so a template never changes what is found.

/** The blocks that show data, which a title and questions can stand on. */
export const SEARCHED_BLOCKS: ReadonlySet<string> = new Set([
  "kpi_tiles",
  "trend",
  "table",
  "pivot",
  "map",
  "waterfall",
  "bridge",
  "drivers",
  "statement",
  "profit_and_loss",
  "metric_card",
  "custom",
]);

/** Blocks that come back when the caller names no kinds, in all and per page. */
export const BLOCKS_MOST = 5;
export const BLOCKS_PER_PAGE = 2;

type Block = CatalogPage["sections"][number]["blocks"][number];

/** A block as one reader sees it, at its place on their page. */
export type SeenBlock = {
  page: { path: string; title: string; labels: readonly string[] };
  /** `<section>.<block>`, counted from 0 in the reader's view of the page. */
  place: string;
  section: string | undefined;
  block: Block;
};

/**
 * The data blocks of the pages search looks in, as this reader gets them: the
 * same blocks at the same places as the page answers. `visible` holds only
 * pages the caller may open, so a page they may not open adds no block, no rank
 * and no count. Guides, pages with `search: false` and entity pages, which need
 * an entity first, are left out.
 */
export async function readerBlocks(
  deps: {
    pool: ReadPool & Queryable;
    authorizer: Authorizer;
    catalog: DatasetCatalog;
    logger?: Logger;
  },
  principal: Principal,
  {
    visible,
    datasets,
    queryable,
    labels,
  }: {
    visible: readonly CatalogPage[];
    /** The datasets the reader may describe, and those they may query. */
    datasets: ReadonlySet<string>;
    queryable: ReadonlySet<string>;
    labels: readonly string[] | undefined;
  },
): Promise<{
  blocks: SeenBlock[];
  masking?: MaskingAudit;
  /** Whether the limited figures could not be decided, and so are all left out. */
  undecided?: true;
}> {
  const searched = visible.filter(
    (page) =>
      page.kind !== "guide" &&
      page.search !== false &&
      page.parameter === null &&
      (labels === undefined ||
        labels.some((label) => page.labels?.includes(label) === true)),
  );
  const projected = searched.map((page) =>
    visibleSections(page.sections, datasets, queryable),
  );
  // A figure limited to a field the reader sees masked is no part of their view.
  // A block links only to a page its reader may open, as in the page answer:
  // without that its key, and so its id, could differ from the page's.
  const open = new Set(visible.map(({ path }) => path));
  const { pages, masking, undecided } = await readableFigures(
    {
      ...deps,
      mayOpen: (paths) =>
        Promise.resolve(new Set(paths.filter((path) => open.has(path)))),
    },
    principal,
    projected,
  )
    .then((read) => ({ ...read, undecided: undefined }))
    .catch((error: unknown) => {
      // Not decided, whether Cerbos or the tag read failed: every limited figure
      // is left out, never shown, and the log and the audit row say so.
      const cause = error instanceof Error ? (error.cause ?? error) : error;
      deps.logger?.warn("limited figures left out of search", {
        error: cause instanceof Error ? cause.message : "unknown",
      });
      return {
        pages: wholeFigures(projected),
        masking: undefined,
        undecided: true as const,
      };
    });
  const blocks = searched.flatMap((page, at) =>
    (pages[at] ?? []).flatMap((section, s) =>
      section.blocks.flatMap((block, b) =>
        SEARCHED_BLOCKS.has(blockKind(block))
          ? [
              {
                page: {
                  path: page.path,
                  title: page.title,
                  labels: page.labels ?? [],
                },
                place: `${String(s)}.${String(b)}`,
                section: section.title,
                block,
              },
            ]
          : [],
      ),
    ),
  );
  return {
    blocks,
    ...(masking && { masking }),
    ...(undecided && { undecided }),
  };
}

/** A block's inputs that say how it is drawn or served, not what it shows. */
const NOT_WORDS = new Set([
  "about",
  "actions",
  "applies_when",
  "code",
  "datasets",
  "draw",
  "exports",
  "hint",
  "hint_metrics",
  "link",
  "links",
  "script",
  "settings",
  "template",
  "title",
  "where",
]);
/** Inputs whose text is a name the page's author wrote for the reader. */
const AUTHOR_LABELS = new Set(["button", "label", "rest", "section"]);
const FIELD = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u;

/**
 * What a block names: its metrics as `dataset.metric`, every string that may be
 * a field as `model.field`, and the names its author wrote. A string that is no
 * field finds no node and no value name, so it adds nothing.
 */
export function blockRefs(block: Block) {
  const metrics = new Set<string>();
  const fields = new Set<string>();
  const labels = new Set<string>();
  const walk = (value: unknown, key: string) => {
    if (typeof value === "string") {
      if (FIELD.test(value)) fields.add(value);
      else if (AUTHOR_LABELS.has(key)) labels.add(value);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    if (Array.isArray(value)) {
      for (const each of value) walk(each, key);
      return;
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.metric === "string" && typeof entry.dataset === "string")
      metrics.add(`${entry.dataset}.${entry.metric}`);
    for (const [name, inner] of Object.entries(entry))
      if (!NOT_WORDS.has(name)) walk(inner, name);
  };
  for (const inputs of Object.values(block)) walk(inputs, "");
  return { metrics, fields, labels };
}

/** What is read of one block, best first. */
type BlockText = {
  n: number;
  /** The block's title and its section's. */
  head: string;
  questions: string;
  /**
   * What else its `about:` says (a decision, an action, a project's section),
   * and its metrics, fields and values by every name a reader may know them by.
   */
  names: string;
  page: string;
  /** Its questions one by one, where one of them needs a press. */
  asks: string[];
};

export type BlockWords = {
  /** The catalog nodes this reader may see, by id. */
  nodes: ReadonlyMap<string, GraphNode>;
  /** A catalog text as this reader may read it (`aliasLookup`). */
  text: (value: string, id: string) => string | null;
  /** The value names this reader gets (`readableValueNames`). */
  valueNames: ValueNames;
};

/**
 * A node's names: its key in words, its label and its aliases, which hold a
 * metric's short name and "Also called". One that names something this reader
 * may not see is left out, as a catalog hit leaves it out.
 */
function namesOf(id: string, { nodes, text }: BlockWords): string[] {
  const node = nodes.get(id);
  if (node === undefined) return [];
  return [
    node.name.replaceAll("_", " "),
    ...[node.label, ...(node.aliases ?? [])].filter(
      (each): each is string => each !== null && text(each, id) === each,
    ),
  ];
}

function textOf(
  { block, section, page }: SeenBlock,
  n: number,
  words: BlockWords,
): BlockText {
  const inputs = Object.values(block)[0] ?? {};
  const about = inputs.about;
  const questions = questionsOf(about);
  const { metrics, fields, labels } = blockRefs(block);
  return {
    n,
    head: [inputs.title ?? "", section ?? ""].join("\n"),
    questions: questions.join("\n"),
    names: [
      ...(about ?? [])
        .flat()
        .filter(
          ({ section: id, origin }) =>
            !(id === "question" && origin === "core"),
        )
        .map(({ text }) => text),
      ...[...metrics].flatMap((ref) => namesOf(`metric:${ref}`, words)),
      ...[...fields].flatMap((field) => [
        ...namesOf(`dimension:${field}`, words),
        ...Object.values(words.valueNames[field]?.names ?? {}),
        ...Object.values(words.valueNames[field]?.also_called ?? {}).flat(),
      ]),
      ...labels,
    ].join("\n"),
    page: page.title,
    asks: openingAsks(block).map(({ text }) => text),
  };
}

/**
 * The blocks that hold any of the asked words, best first. Unlike a page, a
 * block counts with one word: the right one often shares only one with the
 * question. A word that few of the reader's blocks hold counts for more than
 * one that most of them hold, and it counts most in a title, then in a
 * question, then in a name, then in the page's title. Only the reader's own
 * blocks are given, so a hidden one changes nothing. Words are matched by their
 * English stem, at most 64 of them.
 *
 * `asked_by` is the block's question that shares most with the asked words,
 * counted from 1, where its questions are told apart (`asks`). `strong` is
 * the rule a page must meet to be found at all: it holds at least half of the
 * asked words, and both when there are only two.
 */
const rankSql = (blocks: string) => `with asked as (
  select (tsvector_to_array(to_tsvector('english', $2)))[1:64] as words
), blocks as materialized (
  ${blocks}
), held as materialized (
  select n, word,
         case when word = any(head) then 1.0
              when word = any(questions) then 0.8
              when word = any(names) then 0.6
              when word = any(page) then 0.3 end as weight
    from blocks cross join asked cross join unnest(asked.words) as word
   where word = any(head) or word = any(questions)
      or word = any(names) or word = any(page)
), rare as (
  select word, ln(1 + ((select count(*) from blocks) - count(*) + 0.5) / (count(*) + 0.5)) as value
    from held group by word
), ranked as (
  select n, sum(weight * value) as score, count(*) as found
    from held join rare using (word) group by n
)
select ranked.n, best.asked_by,
       ranked.found * 2 >= cardinality(asked.words)
         and (cardinality(asked.words) <> 2 or ranked.found = 2) as strong
  from ranked
  join blocks using (n)
  cross join asked
  left join lateral (
    select ask.turn::int as asked_by
      from jsonb_array_elements(blocks.asks) with ordinality as ask(stems, turn)
     cross join jsonb_array_elements_text(ask.stems) as said(stem)
      join rare on rare.word = said.stem
     group by ask.turn
     order by sum(rare.value) desc, ask.turn
     limit 1
  ) as best on true
 order by ranked.score desc, ranked.n`;

/**
 * The ranking over blocks given as plain texts, which the statement stems
 * itself. Such blocks carry no questions of their own (ask/narrow.ts).
 */
export const BLOCK_SEARCH_SQL = rankSql(`select n, null::jsonb as asks,
         tsvector_to_array(to_tsvector('english', head)) as head,
         tsvector_to_array(to_tsvector('english', questions)) as questions,
         tsvector_to_array(to_tsvector('english', about || ' ' || names)) as names,
         tsvector_to_array(to_tsvector('english', page)) as page
    from jsonb_to_recordset($1::jsonb)
      as block(n int, head text, questions text, about text, names text, page text)`);

/**
 * The same ranking over texts already stemmed, which search keeps between
 * searches (search-words.ts). What was asked is stemmed here, every time.
 */
export const STEMMED_BLOCK_SEARCH_SQL =
  rankSql(`select n, asks, head, questions, names, page
    from jsonb_to_recordset($1::jsonb)
      as block(n int, head text[], questions text[], names text[], page text[],
               asks jsonb)`);

/** The most a summary holds, as the answer's schema allows. */
const SUMMARY_MOST = 240;

function anchorOf(
  seen: SeenBlock,
  words: BlockWords,
  score: number,
  askedBy: number | null,
): SearchAnchor {
  const { page, place, section, block } = seen;
  // The press of the question that was asked: it stands for the block then.
  const asked = askedBy === null ? undefined : openingAsks(block)[askedBy - 1];
  const press = asked?.opens === undefined ? undefined : asked;
  const about = Object.values(block)[0]?.about;
  const measured = [...blockRefs(block).metrics]
    .flatMap((ref) => {
      const id = `metric:${ref}`;
      const label = words.nodes.get(id)?.label;
      return label && words.text(label, id) === label ? [label] : [];
    })
    .join(", ");
  return {
    kind: "block",
    id: `block:${page.path}/${place}-${addressKey(block)}`,
    name: blockLabel(block, page.title, section),
    summary: (press?.text ?? questionsOf(about)[0] ?? measured).slice(
      0,
      SUMMARY_MOST,
    ),
    ...(press && { opens: press.opens }),
    aliases: [],
    labels: [...page.labels],
    page: { path: page.path, title: page.title },
    score,
    from_template: false,
  };
}

/**
 * The best of the reader's blocks for the query. `capped` keeps blocks from
 * crowding out the rest of a search that names no kinds: a few in all and fewer
 * from one page.
 */
export async function searchBlocks(
  db: Queryable,
  seen: readonly SeenBlock[],
  words: BlockWords,
  {
    query,
    limit,
    capped,
    rank,
    stems,
  }: {
    query: string;
    limit: number;
    capped: boolean;
    rank: (position: number) => number;
    stems: WordStems;
  },
): Promise<PageHits> {
  if (seen.length === 0) return { anchors: [], truncated: false };
  const texts = seen.map((each, n) => textOf(each, n, words));
  const stemmed = await stems.of(
    db,
    texts.flatMap((text) => [
      text.head,
      text.questions,
      text.names,
      text.page,
      ...text.asks,
    ]),
  );
  const { rows } = await db.query<{
    n: number;
    asked_by: number | null;
    strong: boolean;
  }>(STEMMED_BLOCK_SEARCH_SQL, [
    JSON.stringify(
      texts.map(({ n, head, questions, names, page, asks }) => ({
        n,
        head: stemmed.get(head),
        questions: stemmed.get(questions),
        names: stemmed.get(names),
        page: stemmed.get(page),
        asks: asks.map((question) => stemmed.get(question)),
      })),
    ),
    query,
  ]);
  const most = capped ? Math.min(limit, BLOCKS_MOST) : limit;
  const taken: { each: SeenBlock; askedBy: number | null; strong: boolean }[] =
    [];
  const perPage = new Map<string, number>();
  for (const { n, asked_by, strong } of rows) {
    const each = seen[n];
    if (each === undefined || taken.length === most) continue;
    const from = perPage.get(each.page.path) ?? 0;
    if (capped && from === BLOCKS_PER_PAGE) continue;
    perPage.set(each.page.path, from + 1);
    taken.push({ each, askedBy: asked_by, strong });
  }
  return {
    truncated: rows.length > taken.length,
    anchors: taken.map(({ each, askedBy, strong }, index) => ({
      ...anchorOf(each, words, rank(index + 1), askedBy),
      strong,
    })),
  };
}
