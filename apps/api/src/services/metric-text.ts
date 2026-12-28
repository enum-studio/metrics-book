import {
  cutOutsideLinks,
  METRIC_LINK,
  METRIC_PAGES,
  metricLinkWords,
  namedReferences,
} from "@metrics-book/charts";
import {
  catalogGraph,
  visibilityKey,
  type CatalogGraph,
} from "./catalog-graph.js";
import type { Queryable } from "./freshness.js";
import {
  definesReference,
  linkedParts,
  otherSpelling,
  SHORT_LIMIT,
} from "./metric-links.js";
import type { CatalogVisibility } from "./visibility.js";

export function firstSentence(text: string | null): string {
  if (text === null) return "";
  const summary = text.replace(/^\s*#{1,6}[ \t]+[^\n]*(?:\n|$)/u, "").trim();
  const point = summary.search(/[.!?](?:\s|$)/u);
  return summary.slice(0, point < 0 ? 240 : Math.min(point + 1, 240));
}

export const VISIBLE_METRICS = `select id, name from catalog_node
  where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
  and not (kind = 'report' and id <> all($2::text[])) and kind = 'metric'`;
export const VISIBLE_FIELDS = `select id, name from catalog_node
  where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
  and not (kind = 'report' and id <> all($2::text[])) and kind in ('dimension', 'dbt_column', 'raw_column')`;
export const VISIBLE_MODELS = `select id from catalog_node
  where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
  and not (kind = 'report' and id <> all($2::text[])) and kind in ('model', 'dbt_model', 'raw_table')`;

// AQL strings and comments are whole tokens, so apostrophes in comments cannot
// start a string. Prose has no strings, and one escape: Markdown's `\_`, which
// shows as an underscore. Keys stay lookup data.
const TOKENS =
  /\{\{|\}\}|\[\[[^\[\]\n]*\]\]|(?<![\w])(?:template:[\w@.-]+\/)?(?:\/?(?:metric|dataset|model|dimension|dbt_model|dbt_column|raw_table|raw_column):)?(?:[a-z_]|\\_)(?:\w|\\_)*(?:\.(?:[a-z_]|\\_)(?:\w|\\_)*)*/gi;
const AQL_TOKENS =
  /'(?:\\[\s\S]|[^'\\])*'?|"(?:\\[\s\S]|[^"\\])*"?|\/\/[^\n]*|\{\{|\}\}|\[\[[^\[\]\n]*\]\]|(?<![\w])(?:template:[\w@.-]+\/)?(?:\/?(?:metric|dataset|model|dimension|dbt_model|dbt_column|raw_table|raw_column):)?[a-z_]\w*(?:\.[a-z_]\w*)*/gi;
/** A `[[key]]` a cut left open at the very end of a text. */
const CUT_KEY = /\[\[([\w.:/@-]+)\]?$/u;
const AQL_WORDS = new Set([
  "true",
  "false",
  "null",
  "is",
  "not",
  "and",
  "or",
  "in",
]);
// Unknown qualifiers depend only on text shape, never hidden metric state,
// so deleting a hidden metric cannot change the answer.
const PROSE_ENDINGS = new Set(
  "yml yaml json csv tsv md sql aml aql py ts js html txt parquet com org net io ai dev co eu uk dk de".split(
    " ",
  ),
);
const scopeOf = (id: string) =>
  id.startsWith("template:") ? id.slice(0, id.indexOf("/")) : "project";
const localName = (id: string) =>
  id.replace(/^template:[\w@.-]+\//i, "").replace(/^\/?[a-z_]+:/i, "");
const modelOf = (name: string) => name.slice(0, name.lastIndexOf("."));
/**
 * What `_key_`, `__key__` or an escaped key may name. Markdown shows the marks
 * or takes them away, and a key may begin or end with underscores of its own, so
 * the bare name is tried with none, one and two on each side.
 */
const withoutEmphasis = (name: string) => {
  const bare = name.replace(/^_+|(?<!_)_+$/gu, "");
  if (bare === "") return [];
  const before = name.indexOf(bare);
  const after = name.length - before - bare.length;
  const upTo = (most: number) => ["", "_", "__"].slice(0, most + 1);
  return upTo(before).flatMap((start) =>
    upTo(after).map((end) => `${start}${bare}${end}`),
  );
};
type Scope = {
  keys: Set<string>;
  hidden: Set<string>;
  datasets: Set<string>;
  models: Set<string>;
  fields: Set<string>;
  knownFields: Set<string>;
};

/**
 * The five reads metricText needs, one statement of five JSON arrays. Three
 * hold the visibility predicate; the other two read every node name and the
 * uses and contains edges, which are lookup data only: none is returned to
 * the caller. catalog_security_test.ts checks each part on its own.
 */
export const METRIC_TEXT_PARTS = {
  metrics: VISIBLE_METRICS,
  fields: VISIBLE_FIELDS,
  models: VISIBLE_MODELS,
  all: "select id, name, kind from catalog_node where kind in ('metric', 'dataset', 'model', 'dbt_model', 'raw_table', 'source', 'resource', 'dimension', 'dbt_column', 'raw_column')",
  edges:
    "select child_id, parent_id from catalog_edge where edge_type in ('uses', 'contains')",
} as const;
export const METRIC_TEXT_STATEMENT = `select ${Object.entries(METRIC_TEXT_PARTS)
  .map(
    ([name, statement]) =>
      `(select coalesce(json_agg(r), '[]'::json) from (${statement}) r) as "${name}"`,
  )
  .join(",\n  ")}`;

export type MetricTextParts = {
  metrics: { id: string; name: string }[];
  fields: { id: string; name: string }[];
  models: { id: string }[];
  all: { id: string; name: string; kind: string }[];
  edges: { child_id: string; parent_id: string }[];
};

const ALL_KINDS = new Set([
  "metric",
  "dataset",
  "model",
  "dbt_model",
  "raw_table",
  "source",
  "resource",
  "dimension",
  "dbt_column",
  "raw_column",
]);

/**
 * The five parts of METRIC_TEXT_STATEMENT, read from the kept graph.
 * catalog-graph_security_test.ts holds each to its statement.
 */
export function metricTextParts(
  graph: CatalogGraph,
  allowed: CatalogVisibility,
): MetricTextParts {
  const visible = graph.visible(allowed);
  const of = (kinds: readonly string[]) =>
    visible.filter((node) => kinds.includes(node.kind));
  return {
    metrics: of(["metric"]).map(({ id, name }) => ({ id, name })),
    fields: of(["dimension", "dbt_column", "raw_column"]).map(
      ({ id, name }) => ({ id, name }),
    ),
    models: of(["model", "dbt_model", "raw_table"]).map(({ id }) => ({ id })),
    all: graph.nodes
      .filter((node) => ALL_KINDS.has(node.kind))
      .map(({ id, name, kind }) => ({ id, name, kind })),
    edges: graph.edges
      .filter((edge) => edge.type === "uses" || edge.type === "contains")
      .map((edge) => ({ child_id: edge.child, parent_id: edge.parent })),
  };
}

/**
 * The redaction one visibility reads prose under. It is built once per kept
 * graph and visibility: two readers share it only when Cerbos gave them the
 * same datasets and reports.
 */
export async function metricText(db: Queryable, allowed: CatalogVisibility) {
  const graph = await catalogGraph(db);
  return textFor(graph, allowed);
}

function textFor(graph: CatalogGraph, allowed: CatalogVisibility) {
  return graph.kept(`metric text\u0000${visibilityKey(allowed)}`, () =>
    redactionOf(metricTextParts(graph, allowed)),
  );
}

/**
 * A metric's name by its `[[key]]` for one reader: only a metric this
 * visibility shows and AML does not hide, in the scope of the text it is
 * written in, preferring the text's own dataset.
 */
function namesFor(graph: CatalogGraph, allowed: CatalogVisibility) {
  return graph.kept(`metric names\u0000${visibilityKey(allowed)}`, () => {
    const named = new Map<
      string,
      { dataset: string | null; label: string }[]
    >();
    for (const node of graph.visible(allowed)) {
      if (node.kind !== "metric" || node.hidden || node.label === null)
        continue;
      const key = `${scopeOf(node.id)}\u0000${node.name.toLowerCase()}`;
      named.set(key, [
        ...(named.get(key) ?? []),
        { dataset: node.dataset, label: node.label },
      ]);
    }
    return (key: string, id: string) => {
      // `dataset.metric` names one dataset's metric; a bare key prefers the
      // text's own dataset. A template's full id reads as its key in words.
      if (key.includes(":")) return undefined;
      const dot = key.lastIndexOf(".");
      const found = named.get(
        `${scopeOf(id)}\u0000${key.slice(dot + 1).toLowerCase()}`,
      );
      if (dot >= 0)
        return found?.find(
          (each) =>
            each.dataset?.toLowerCase() === key.slice(0, dot).toLowerCase(),
        )?.label;
      const dataset = graph.byId.get(id)?.dataset;
      return (found?.find((each) => each.dataset === dataset) ?? found?.[0])
        ?.label;
    };
  });
}

/**
 * How much of a text short text keeps: its first sentence, as a list's
 * summary; its first 240 characters, as an anchor; or all of it, for a text
 * already as short as it should be.
 */
export type ShortCut = "sentence" | "anchor" | "whole";

/**
 * Prose for one reader as plain short text: redacted once, on the text as
 * stored, then each link to a metric read as its words, then cut, then each
 * `[[key]]` read as the metric's name. Never pass
 * it text that is already redacted: redacting "another metric" again can tell
 * whether a hidden metric of that name exists. A name longer than its key can
 * pass the limit, so the named text is cut again at a whole word.
 *
 * For a summary, an anchor or a hint people read as words; a full
 * description keeps its links for a renderer that draws them.
 */
export async function shortTextFor(db: Queryable, allowed: CatalogVisibility) {
  const graph = await catalogGraph(db);
  const redact = textFor(graph, allowed);
  const names = namesFor(graph, allowed);
  return (text: string | null, id: string, cut: ShortCut = "sentence") => {
    const shown = redact(text, id) ?? "";
    const kept =
      cut === "sentence"
        ? cutOutsideLinks(shown, firstSentence)
        : cut === "anchor"
          ? metricLinkWords(shown).slice(0, SHORT_LIMIT)
          : metricLinkWords(shown);
    const named = namedReferences(kept, (key) => names(key, id));
    return cut === "whole" || named.length <= SHORT_LIMIT
      ? named
      : `${named.slice(0, SHORT_LIMIT - 1).replace(/\s+\S*$/u, "")}…`;
  };
}

/** Only nodes with withheld aliases need a replacement for their stored aliases. */
export async function aliasLookup(db: Queryable, allowed: CatalogVisibility) {
  const graph = await catalogGraph(db);
  const text = textFor(graph, allowed);
  return graph.kept(`lookup aliases\u0000${visibilityKey(allowed)}`, () => {
    const visible: Record<string, string[]> = {};
    const documents = new Map<
      string,
      { aliases: string[]; continuations: number }
    >();
    for (const { id, aliases } of graph.visible(allowed)) {
      if (!aliases?.length) continue;
      const readable = aliases.filter((alias) => text(alias, id) === alias);
      if (readable.length === aliases.length) continue;
      visible[id] = readable;
      // The runner joins aliases with a comma. A legacy alias may span lines.
      const continuations = aliases.join(", ").split("\n").length - 1;
      documents.set(id, { aliases: readable, continuations });
    }
    return { aliases: JSON.stringify(visible), documents, text };
  });
}

/** The redaction of METRIC_TEXT_PARTS' answers, without a database. */
export function redactionOf({
  metrics,
  fields,
  models,
  all,
  edges,
}: MetricTextParts) {
  const scopes = new Map<string, Scope>();
  const context = (scope: string) => {
    let value = scopes.get(scope);
    if (!value) {
      value = {
        keys: new Set(),
        hidden: new Set(),
        datasets: new Set(),
        models: new Set(),
        fields: new Set(),
        knownFields: new Set(),
      };
      scopes.set(scope, value);
    }
    return value;
  };
  const visibleIds = new Set<string>();
  // An address has one spelling, letter case included.
  const linkable = new Set<string>();
  for (const metric of metrics) {
    visibleIds.add(metric.id.toLowerCase());
    linkable.add(metric.id);
    context(scopeOf(metric.id)).keys.add(metric.name.toLowerCase());
  }
  for (const model of models)
    context(scopeOf(model.id)).models.add(localName(model.id).toLowerCase());
  const ownKeys = new Map<string, string>();
  const modelFields = new Map<string, Set<string>>();
  for (const field of fields) {
    const scope = scopeOf(field.id),
      name = localName(field.id).toLowerCase();
    context(scope).fields.add(name);
    ownKeys.set(field.id, field.name.toLowerCase());
    const owner = `${scope}/${modelOf(name)}`;
    const names = modelFields.get(owner) ?? new Set<string>();
    names.add(field.name.toLowerCase());
    modelFields.set(owner, names);
  }
  const knownQualifiers = new Set<string>();
  for (const node of all) {
    // Classify across scopes and visibility so unknown prose cannot expose a
    // hidden model, including a model with no catalogued fields.
    if (
      [
        "dataset",
        "model",
        "dbt_model",
        "raw_table",
        "source",
        "resource",
      ].includes(node.kind)
    ) {
      // The tokeniser sees the suffix of a hyphenated dataset name.
      for (const part of localName(node.id).toLowerCase().split("."))
        knownQualifiers.add(part.slice(part.lastIndexOf("-") + 1));
    }
    const scope = context(scopeOf(node.id));
    if (node.kind === "metric" && !scope.keys.has(node.name.toLowerCase()))
      scope.hidden.add(node.name.toLowerCase());
    else if (node.kind === "dataset")
      scope.datasets.add(localName(node.id).toLowerCase());
    else if (["dimension", "dbt_column", "raw_column"].includes(node.kind))
      scope.knownFields.add(localName(node.id).toLowerCase());
  }
  // Keep model membership once per edge instead of copying thousands of fields.
  const ownModels = new Map<string, Set<string>>();
  const addOwner = (id: string, owner: string) => {
    if (!modelFields.has(owner)) return;
    const owners = ownModels.get(id) ?? new Set<string>();
    owners.add(owner);
    ownModels.set(id, owners);
  };
  for (const edge of edges) {
    const scope = scopeOf(edge.child_id),
      parent = localName(edge.parent_id).toLowerCase();
    const owner =
      edge.parent_id.includes("column:") ||
      edge.parent_id.includes("dimension:")
        ? modelOf(parent)
        : parent;
    addOwner(edge.child_id, `${scope}/${owner}`);
  }
  for (const model of models)
    addOwner(
      model.id,
      `${scopeOf(model.id)}/${localName(model.id).toLowerCase()}`,
    );
  for (const field of fields)
    addOwner(
      field.id,
      `${scopeOf(field.id)}/${modelOf(localName(field.id).toLowerCase())}`,
    );
  const ownsField = (id: string, name: string) => {
    for (const owner of ownModels.get(id) ?? [])
      if (modelFields.get(owner)?.has(name)) return true;
    return false;
  };

  const redact = (
    text: string | null,
    id: string,
    mode: "prose" | "aql" = "prose",
  ): string | null => {
    const scope = scopeOf(id),
      current = context(scope);
    let interpolation = false;
    const visibleReference = (reference: string) => {
      const canonical = reference
        .replace(/^\/metric:/, "metric:")
        .replace("/dataset:", "/metric:");
      return visibleIds.has(
        canonical.startsWith("template:") || canonical.startsWith("metric:")
          ? canonical
          : `${scope === "project" ? "" : `${scope}/`}metric:${canonical}`,
      );
    };
    const named = (part: string) =>
      part.replace(
        mode === "aql" ? AQL_TOKENS : TOKENS,
        (reference: string, offset: number, input: string) => {
          if (reference === "{{" || reference === "}}") {
            interpolation = reference === "{{";
            return reference;
          }
          if (reference.startsWith("'") || reference.startsWith('"'))
            return reference;
          if (reference.startsWith("//")) return redact(reference, id) ?? "";
          const token =
            mode === "prose"
              ? reference.toLowerCase().replaceAll("\\_", "_")
              : reference.toLowerCase();
          if (token.startsWith("[[")) {
            const key = token.slice(2, -2);
            return current.keys.has(key) || visibleReference(key)
              ? reference
              : "another metric";
          }
          const explicitMetric =
            token.startsWith("metric:") ||
            token.startsWith("/metric:") ||
            token.includes("/metric:");
          if (explicitMetric)
            return visibleReference(token) ? reference : "another metric";
          const namespace = token.startsWith("template:")
            ? scopeOf(token)
            : scope;
          const name = localName(token),
            target = context(namespace);
          if (name.includes(".")) {
            const parts = name.split(".");
            if (
              interpolation &&
              input[offset - 1] === "#" &&
              token === name &&
              parts.length === 2 &&
              parts[0] === "source"
            )
              return reference;
            if (
              token === name &&
              !parts.some((part) => knownQualifiers.has(part)) &&
              mode === "prose" &&
              !interpolation &&
              (input[offset - 1] === "@" ||
                parts.every((part) => part.length === 1) ||
                PROSE_ENDINGS.has(parts.at(-1) ?? ""))
            )
              return reference;
            if (visibleReference(token)) return reference;
            const model = modelOf(name);
            return !target.datasets.has(model) &&
              target.models.has(model) &&
              (!target.knownFields.has(name) || target.fields.has(name))
              ? reference
              : "another metric";
          }
          if (
            mode === "aql" &&
            (AQL_WORDS.has(token) ||
              /^\s*[(:]/u.test(input.slice(offset + reference.length)) ||
              current.models.has(token) ||
              ownsField(id, token))
          )
            return reference;
          const prefixed = token !== name;
          const hides = (key: string) =>
            prefixed
              ? (target.hidden.has(key) || current.hidden.has(key)) &&
                !target.models.has(key) &&
                !target.datasets.has(key)
              : current.hidden.has(key) && ownKeys.get(id) !== key;
          if (hides(name)) return "another metric";
          if (
            mode === "aql" ||
            ownKeys.get(id) === token ||
            (prefixed
              ? target.models.has(name) || target.datasets.has(name)
              : current.keys.has(token)) ||
            !withoutEmphasis(name).some(hides)
          )
            return reference;
          const [before = ""] = /^[_\\]*/u.exec(reference) ?? [];
          const [after = ""] = /(?<![_\\])[_\\]+$/u.exec(reference) ?? [];
          return `${before}another metric${after}`;
        },
      );
    if (text === null) return null;
    if (mode === "aql") return named(text);
    // A key a cut left open names nothing yet, so it goes where it could still
    // become a hidden metric's.
    const ending = (part: string) => {
      const cut = CUT_KEY.exec(part);
      const start = cut?.[1]?.replace(/^.*[/:.]/u, "").toLowerCase();
      return cut === null ||
        start === undefined ||
        ![...current.hidden].some((key) => key.startsWith(start))
        ? named(part)
        : `${named(part.slice(0, cut.index))}another metric`;
    };
    const parts = linkedParts(text);
    return parts
      .map((part, index) => {
        if (part.kind === "withheld") {
          interpolation = false;
          return "another metric";
        }
        if (part.kind === "text")
          return index === parts.length - 1
            ? ending(part.text)
            : named(part.text);
        const { words, dataset, metric } = part.link;
        // Its words can still name a metric other than the one it opens.
        return linkable.has(
          `${scope === "project" ? "" : `${scope}/`}metric:${dataset}.${metric}`,
        )
          ? `[${named(words)}](${METRIC_PAGES}${dataset}/${metric})`
          : "another metric";
      })
      .join("");
  };
  return redact;
}

const ONE = String.raw`(?:\[\[[^\]\n]+\]\]|${METRIC_LINK})`;
/** A line about one linked metric: any mark, the link, then a colon. */
const ABOUT_ONE = new RegExp(
  String.raw`^(?:\d+[.)]\s|(?!\[\[|${METRIC_LINK})[^\p{L}\p{N}])*${ONE}[^\p{L}\p{N}\s:]*:`,
  "u",
);
/** Plain words or a link, which carry the line before them on: no mark, number or blank. */
const CARRIED_ON = /^\s*(?!\d+[.)]\s)[\p{L}\p{N}[]/u;
const ABOUT_OTHERS = new Set(["use instead", "when it moves"]);

/**
 * A section about other metrics, for one reader. What is said of a hidden
 * metric would tell that it exists, and no layout says safely where that ends.
 * So a section that names one keeps only its lines about one linked metric,
 * `- [words](/catalog/metrics/...): ...` or `- [[key]]: ...`, that stand alone
 * and name nothing hidden themselves. One with a metric's address in any other
 * spelling is left out whole: its words can stand on any line.
 */
function sectionAboutOthers(
  redact: Awaited<ReturnType<typeof metricText>>,
  id: string,
  text: string,
): string {
  // redact only ever replaces what this reader may not see.
  if (redact(text, id) === text) return text;
  if (otherSpelling(text)) return "";
  return text
    .split(/\r\n|\r|\n/u)
    .filter((line, at, lines) => {
      const next = lines[at + 1] ?? "";
      const alone = ABOUT_ONE.test(next) || !CARRIED_ON.test(next);
      return ABOUT_ONE.test(line) && alone && redact(line, id) === line;
    })
    .join("\n");
}

/**
 * What tells a node from its look-alikes, on one line for one reader: a
 * metric's "Use instead" or a term's "Not the same as". It is made of other
 * metrics' names, so it is never served without redact.
 */
export function distinctionOf(
  attrs: { use_instead: string | null; not_the_same_as: string | null },
  id: string,
  redact: Awaited<ReturnType<typeof metricText>>,
): { use_instead?: string; not_the_same_as?: string } {
  const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();
  const instead = oneLine(
    sectionAboutOthers(redact, id, attrs.use_instead ?? ""),
  );
  const other = oneLine(redact(attrs.not_the_same_as, id) ?? "");
  return {
    ...(instead !== "" && { use_instead: instead }),
    ...(other !== "" && { not_the_same_as: other }),
  };
}

/** A description's `**Label:**` sections, split as the build splits them. */
const SECTION_LABEL = /^\*\*([^*\n]+):\*\*/mu;
const isFormula = (label: string) => label.trim().toLowerCase() === "formula";
const isAboutOthers = (label: string) =>
  ABOUT_OTHERS.has(label.trim().toLowerCase());

/**
 * A metric's formula and AQL for one reader, withheld together when either
 * names a metric, field or model the reader may not see. Replacing only the
 * hidden name would still show the arrangement, such as a parent minus its
 * siblings minus another metric, that the tree collapse withholds, and a
 * reader of the parent and siblings could subtract the hidden value.
 *
 * The built documentation repeats the formula as its Formula section, so that
 * section decides with them and is left out whenever they are withheld. "Use
 * instead" and "When it moves" are cut down when they name a hidden metric, and
 * so may go whole. Every other section is prose and keeps the per-name redaction.
 */
export function definitionTexts(
  redact: Awaited<ReturnType<typeof metricText>>,
  id: string,
  formula: string | null,
  aql: string | null,
  documentation: Readonly<Record<string, string>> = {},
): {
  formula: string | null;
  aql: string | null;
  definition_hidden?: true;
  documentation: Record<string, string>;
} {
  // A name one section gives a metric's address can link words of any other.
  if ([formula ?? "", ...Object.values(documentation)].some(definesReference))
    return {
      formula: null,
      aql: null,
      definition_hidden: true,
      documentation: {},
    };
  // redact only ever replaces what this reader may not see.
  const hidden =
    redact(formula, id) !== formula ||
    redact(aql, id, "aql") !== aql ||
    Object.entries(documentation).some(
      ([label, text]) => isFormula(label) && redact(text, id) !== text,
    );
  const sections = Object.fromEntries(
    Object.entries(documentation)
      .filter(([label]) => !(hidden && isFormula(label)))
      .map(([label, text]): [string, string] => [
        label,
        isAboutOthers(label)
          ? sectionAboutOthers(redact, id, text)
          : (redact(text, id) ?? ""),
      ])
      .filter(([label, text]) => !(isAboutOthers(label) && text.trim() === "")),
  );
  return hidden
    ? {
        formula: null,
        aql: null,
        definition_hidden: true,
        documentation: sections,
      }
    : { formula, aql, documentation: sections };
}

/**
 * A metric's whole description as anfra serves it, and its AQL, for one
 * reader. The description holds the Formula section too, so that section is
 * left out whenever definitionTexts withholds the definition.
 */
export function describedMetricTexts(
  redact: Awaited<ReturnType<typeof metricText>>,
  id: string,
  description: string | null,
  aql: string | null,
): { description: string | null; aql: string | null } {
  if (description !== null && definesReference(description))
    return { description: redact(description, id), aql: null };
  // [label, body] pairs follow the text before the first label.
  const parts = (description ?? "").split(SECTION_LABEL);
  const formulas = [];
  for (let i = 1; i < parts.length; i += 2)
    if (isFormula(parts[i] ?? "")) formulas.push(parts[i + 1] ?? "");
  // No token or link spans a blank line, so the joined sections change only
  // where one does.
  const shown = definitionTexts(redact, id, formulas.join("\n\n"), aql);
  let kept = redact(parts[0] ?? "", id) ?? "";
  for (let i = 1; i < parts.length; i += 2) {
    const label = parts[i] ?? "";
    const body = parts[i + 1] ?? "";
    if (shown.definition_hidden && isFormula(label)) continue;
    const text = isAboutOthers(label)
      ? sectionAboutOthers(redact, id, body)
      : (redact(body, id) ?? "");
    if (isAboutOthers(label) && text.trim() === "" && body.trim() !== "")
      continue;
    // A list cut down still starts under its label, and the next label on a
    // line of its own.
    const lead = isAboutOthers(label) && text !== body ? "\n" : "";
    const space = body.slice(body.trimEnd().length);
    kept += `**${redact(label, id) ?? ""}:**${lead}${text.trimEnd()}${space}`;
  }
  return {
    description: description === null ? null : kept,
    aql: shown.aql,
  };
}
