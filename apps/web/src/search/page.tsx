import { queryOptions, useQuery } from "@tanstack/react-query";
import {
  getRouteApi,
  Link,
  linkOptions,
  useLocation,
} from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, read } from "../api/client";
import type { paths } from "../api/schema";
import { words } from "../catalog/formula/formula";
import { splitMetricName } from "../catalog/metric/identity";
import { isSearchShortcut } from "../shell/nav";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import { readable, sentence } from "../shell/text";
import { treeQuery } from "../api/catalog";
import { KindLink, type LinkKind } from "../shell/ui";
import type { SearchState } from "../url-state";
import { ShortText } from "../catalog/short-text";

type Answer =
  paths["/api/v1/search"]["get"]["responses"][200]["content"]["application/json"];
type Hit = Answer["anchors"][number];
const FIELD_KINDS: readonly Hit["kind"][] = [
  "dimension",
  "dbt_column",
  "raw_column",
];
const route = getRouteApi("/shell/notree/search");
const TYPES = [
  { type: "metric", label: "Metrics", kinds: "metric" },
  { type: "term", label: "Terms", kinds: "term" },
  { type: "dataset", label: "Datasets", kinds: "dataset" },
  { type: "field", label: "Fields", kinds: "dimension,column" },
  { type: "model", label: "Tables", kinds: "model" },
  { type: "report", label: "Reports", kinds: "page,report" },
] as const;

const searchQuery = (q: string, type?: SearchState["type"]) =>
  queryOptions({
    queryKey: ["search", q, type],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/search", {
          params: {
            query: {
              q,
              kinds:
                TYPES.find((item) => item.type === type)?.kinds ??
                TYPES.map((item) => item.kinds).join(","),
              limit: 50,
            },
          },
          signal,
        }),
      ),
  });

function destination(hit: Hit, term: boolean) {
  // Library nodes keep their namespace; an installed page may name another definition.
  if (hit.from_template)
    return linkOptions({
      to: "/catalog/lineage/$node",
      params: { node: hit.id },
    });
  const name = hit.id.replace(/^[^:]+:/u, "");
  if (hit.kind === "metric") {
    const { dataset, metric } = splitMetricName(name);
    return linkOptions({
      to: "/catalog/metrics/$dataset/$metric",
      params: { dataset, metric },
    });
  }
  if (term)
    return linkOptions({
      to: "/catalog/terms/$name",
      params: { name: hit.id },
    });
  if (hit.kind === "dataset")
    return linkOptions({ to: "/catalog/datasets/$name", params: { name } });
  if (hit.kind === "report")
    return linkOptions({ to: "/reports/$", params: { _splat: name } });
  if (hit.kind === "page")
    return linkOptions({ to: "/pages/$", params: { _splat: name } });
  return linkOptions({
    to: "/catalog/lineage/$node",
    params: { node: hit.id },
  });
}

/** What a hit is, for the project's own link when the catalog or reports are off. An installed definition keeps its kind, even one from a template; a library item the project lacks ("template:<name>@<version>/<id>") and the lineage nodes fall back to a model. */
function linkOf(
  hit: Hit,
  term: boolean,
): { kind: LinkKind; values: Record<string, string> } {
  if (hit.id.startsWith("template:"))
    return { kind: "model", values: { name: hit.id } };
  const own = hit.id;
  const name = own.replace(/^[^:]+:/u, "");
  if (hit.kind === "metric") {
    const { dataset, metric } = splitMetricName(name);
    return { kind: "metric", values: { dataset, name: metric } };
  }
  if (term) return { kind: "term", values: { name: own } };
  if (hit.kind === "dataset") return { kind: "dataset", values: { name } };
  if (hit.kind === "report" || hit.kind === "page")
    return { kind: hit.kind, values: { path: name } };
  return { kind: "model", values: { name: hit.id } };
}

const KIND_NAMES: Partial<Record<Hit["kind"], string>> = {
  dimension: "Field",
  dbt_column: "Column",
  raw_column: "Raw column",
  raw_table: "Raw table",
  dbt_model: "dbt model",
  model: "Table",
};

function Result({
  hit,
  term,
  title,
}: {
  hit: Hit;
  term: boolean;
  title: string;
}) {
  const table = hit.id.replace(/^.*:/u, "").split(".").slice(0, -1).join(".");
  const context = [
    KIND_NAMES[hit.kind],
    FIELD_KINDS.includes(hit.kind) ? readable(table) : undefined,
    hit.from_template ? "From template" : undefined,
  ].filter((part) => part !== undefined);
  const className = "block rounded px-3 py-2.5 hover:bg-state-hover";
  const { kind, values } = linkOf(hit, term);
  return (
    <KindLink
      kind={kind}
      values={values}
      className={className}
      render={(content) => (
        <Link {...destination(hit, term)} className={className}>
          {content}
        </Link>
      )}
    >
      <span
        title={hit.name}
        className="block min-w-0 break-words font-medium text-ink"
      >
        {title}
      </span>
      {context.length > 0 && (
        <span className="block break-words text-meta text-ink-muted">
          {context.join(" · ")}
        </span>
      )}
      {hit.summary && (
        <span className="mt-0.5 block max-w-(--measure) text-ink-secondary">
          <ShortText text={hit.summary} />
        </span>
      )}
      {hit.aliases.length > 0 && (
        <span className="mt-0.5 block text-meta text-ink-muted">
          Also called {hit.aliases.join(", ")}
        </span>
      )}
    </KindLink>
  );
}

function Group({
  label,
  hits,
  isTerm,
  titleOf,
}: {
  label: string;
  hits: Hit[];
  isTerm: (hit: Hit) => boolean;
  titleOf: (hit: Hit) => string;
}) {
  const [all, setAll] = useState(false);
  if (hits.length === 0) return null;
  return (
    <section aria-label={label}>
      <h2 className="section-title mb-1 flex items-baseline gap-2">
        {label}
        <span className="text-meta font-normal text-ink-muted">
          {hits.length}
        </span>
      </h2>
      <div className="-mx-3 divide-y divide-border">
        {(all ? hits : hits.slice(0, 5)).map((hit) => (
          <Result
            key={hit.id}
            hit={hit}
            term={isTerm(hit)}
            title={titleOf(hit)}
          />
        ))}
      </div>
      {!all && hits.length > 5 && (
        <button
          type="button"
          className="mb-button mt-2"
          onClick={() => {
            setAll(true);
          }}
        >
          Show all {hits.length}
        </button>
      )}
    </section>
  );
}

export default function SearchPage() {
  const { q, type } = route.useSearch();
  const fieldValue = useLocation({
    select: (location) => location.search.q ?? "",
  });
  const navigate = route.useNavigate();
  const [query, setQuery] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(q.trim());
    }, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, [q]);
  useEffect(() => {
    const focus = (event: KeyboardEvent) => {
      if (!isSearchShortcut(event)) return;
      event.preventDefault();
      field.current?.focus();
    };
    window.addEventListener("keydown", focus);
    return () => {
      window.removeEventListener("keydown", focus);
    };
  }, []);
  const result = useQuery({
    ...searchQuery(query, type),
    enabled: query !== "" && query === q.trim(),
  });
  const tree = useQuery(treeQuery);
  const isTerm = (hit: Hit) =>
    hit.kind === "term" ||
    (hit.kind === "dimension" &&
      (type === "term" ||
        tree.data?.terms.some((term) => term.id === hit.id) === true));
  const groupType = (hit: Hit) =>
    isTerm(hit) && type !== "field"
      ? "term"
      : FIELD_KINDS.includes(hit.kind)
        ? "field"
        : hit.kind === "dbt_model"
          ? "model"
          : hit.kind === "page"
            ? "report"
            : hit.kind;
  const metrics = tree.data?.domains.flatMap((domain) => domain.metrics);
  const titleOf = (hit: Hit) => {
    if (hit.kind === "metric") {
      const metric = metrics?.find((each) => each.name === hit.name);
      return metric?.label ?? sentence(words(hit.name));
    }
    // A report's title is written for readers, not made from a key.
    if (hit.kind === "page") return hit.name;
    if (hit.kind === "term") return sentence(hit.name);
    if (hit.kind === "dataset")
      return (
        tree.data?.datasets.find((each) => each.name === hit.name)?.label ??
        sentence(hit.name)
      );
    return readable(hit.name);
  };
  const hits = result.data?.anchors;
  const first = hits?.[0];
  const best = first !== undefined && first.score >= 0.5 ? first : undefined;
  // A question finds its report by what the report is for, not by name.
  const weak =
    first !== undefined &&
    best === undefined &&
    hits?.some((hit) => hit.kind === "page") !== true;
  return (
    <div className="max-w-3xl">
      <h1 className="page-title">Search</h1>
      <label className="field mt-3 flex h-10 w-full items-center gap-2 px-3 focus-within:border-accent">
        <Search size={16} strokeWidth={1.5} aria-hidden="true" />
        <input
          ref={field}
          id="catalog-search-query"
          type="search"
          // Search is a page of its own: arriving here means typing next.
          autoFocus
          aria-label="Search query"
          placeholder="Search metrics, terms, datasets, fields, tables and reports"
          value={fieldValue}
          className="min-w-0 flex-1 bg-transparent text-body text-ink outline-none placeholder:text-ui placeholder:text-ink-muted"
          onChange={(event) => {
            void navigate({
              search: { q: event.target.value, type },
              replace: true,
            });
          }}
        />
      </label>
      <nav aria-label="Result type" className="tabs mt-3">
        {[{ type: undefined, label: "All" }, ...TYPES].map((item) => (
          <Link
            key={item.label}
            to="/search"
            search={{ q, type: item.type }}
            replace
            aria-current={type === item.type ? "page" : undefined}
            activeProps={{}}
            className="tab"
          >
            {item.label}
          </Link>
        ))}
      </nav>
      <div className="mt-5 space-y-6">
        {q.trim() === "" ? (
          <EmptyState title="Search the catalog">
            Find metrics, terms, datasets, fields, tables and reports.
          </EmptyState>
        ) : query !== q.trim() || result.isPending ? (
          <Loading what="search results" />
        ) : result.isError ? (
          <ErrorState
            error={result.error}
            retry={() => {
              void result.refetch();
            }}
          />
        ) : (
          <>
            {weak && (
              <p className="text-ink-secondary">
                No strong match. Try a metric name or another phrase.
              </p>
            )}
            {best !== undefined && (
              <section aria-label="Top result">
                <h2 className="section-title mb-1">Top result</h2>
                <div className="-mx-3">
                  <Result
                    hit={best}
                    term={isTerm(best)}
                    title={titleOf(best)}
                  />
                </div>
              </section>
            )}
            {result.data.anchors.length === 0 ? (
              <EmptyState title="No results">
                Try another word
                {type === undefined ? "." : ", or search in All."}
              </EmptyState>
            ) : (
              TYPES.map(({ type: group, label }) => (
                <Group
                  key={`${query}:${type ?? "all"}:${group}`}
                  label={label}
                  hits={result.data.anchors.filter(
                    (hit) => groupType(hit) === group && hit.id !== best?.id,
                  )}
                  isTerm={isTerm}
                  titleOf={titleOf}
                />
              ))
            )}
            {result.data.truncated && (
              <p className="text-ink-muted">
                More results exist. Search for something more specific, or pick
                a type.
              </p>
            )}
            {result.data.notice && (
              <p className="text-meta text-ink-muted">{result.data.notice}</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
