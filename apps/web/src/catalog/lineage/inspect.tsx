import { ModelColumns } from "../models/columns";
import { ModelPreview, ModelSql } from "../models/material";
import { ModelTestsTab } from "../models/tests";
import ReactMarkdown from "react-markdown";
import { useQuery } from "@tanstack/react-query";
import { meQuery } from "../../shell/theme";
import {
  Link,
  linkOptions,
  useNavigate,
  useParams,
} from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ReadableName } from "../../shell/page";
import { PolicyTags } from "../../shell/policy-tags";
import type { ModelView } from "../../url-state";
import type { LineageNode } from "./graph";
import { ModelManifest } from "./manifest";
import { nodeId } from "./queries";

const sources = import.meta.glob<string>(
  "../../../../../templates/ecommerce/transform/{models,sample_models}/**/*.sql",
  { query: "?raw", import: "default" },
);

function TemplateSource({ model, column }: { model: string; column?: string }) {
  const pre = useRef<HTMLPreElement>(null);
  const [code, setCode] = useState("");
  const [failed, setFailed] = useState(false);
  const entry = Object.entries(sources).find(([path]) =>
    path.endsWith(`/${model}.sql`),
  );
  const index = column
    ? (Array.from(code.matchAll(/[a-z_][a-z0-9_$]*/gi)).find(
        (match) => match[0].toLowerCase() === column.toLowerCase(),
      )?.index ?? -1)
    : -1;
  useLayoutEffect(() => {
    const el = pre.current;
    const mark = el?.querySelector("mark");
    if (el && mark)
      el.scrollTop +=
        mark.getBoundingClientRect().top -
        el.getBoundingClientRect().top -
        el.clientHeight / 3;
  }, [code, column]);
  const load = entry?.[1];
  useEffect(() => {
    let alive = true;
    if (load)
      void load().then(
        (value) => {
          if (alive) setCode(value);
        },
        () => {
          if (alive) setFailed(true);
        },
      );
    return () => {
      alive = false;
    };
  }, [load]);
  if (!entry) return <p>No SQL source has been published for this model.</p>;
  const [path] = entry;
  return (
    <section className="lineage-source">
      <p className="text-meta text-ink-secondary">
        Ecommerce template · <code>{path.split("/transform/")[1]}</code>
      </p>
      {failed ? (
        <p role="alert">The template source could not be loaded.</p>
      ) : code ? (
        <pre ref={pre} tabIndex={0} aria-label="Ecommerce template SQL">
          <code>
            {index < 0 || !column ? (
              code
            ) : (
              <>
                {code.slice(0, index)}
                <mark>{code.slice(index, index + column.length)}</mark>
                {code.slice(index + column.length)}
              </>
            )}
          </code>
        </pre>
      ) : (
        <p role="status">Loading SQL…</p>
      )}
    </section>
  );
}

/**
 * Where a node's full page is, as options for a `Link` or `navigate`: the page
 * that is its definition. None for a node already on its own page, or with no
 * page (a column, a source, a metric without a dataset).
 */
export function fullPageLink(node: LineageNode, current?: string) {
  if (
    current !== undefined &&
    (node.node_kind === "dbt_model" || node.node_kind === "raw_table") &&
    nodeId(current) === node.id
  )
    return undefined;
  switch (node.node_kind) {
    case "dbt_model":
    case "raw_table":
      return linkOptions({
        to: "/catalog/lineage/$node",
        params: { node: node.id },
      });
    case "metric":
      return node.dataset
        ? linkOptions({
            to: "/catalog/metrics/$dataset/$metric",
            params: { dataset: node.dataset, metric: node.name },
          })
        : undefined;
    case "dataset":
      return linkOptions({
        to: "/catalog/datasets/$name",
        params: { name: node.name },
      });
    case "report":
      return linkOptions({
        to: "/catalog/reports/$",
        params: { _splat: node.id.replace(/^report:/u, "") },
      });
    default:
      return undefined;
  }
}

/** Whether a node has a full page other than the current one. */
export function hasFullPage(node: LineageNode, current?: string) {
  return fullPageLink(node, current) !== undefined;
}

/** Opens a node's full page, for a menu: the same targets as `FullPageLink`. */
export function useOpenFullPage() {
  const navigate = useNavigate();
  // Stable, so a menu built from it does not change on every render.
  return useCallback(
    (node: LineageNode) => {
      const options = fullPageLink(node);
      if (options) void navigate(options);
    },
    [navigate],
  );
}

/** The way from a node's preview to the page that is its definition. A node already on its own page needs none. */
export function FullPageLink({
  node,
  current,
  label = "Open full page",
  primary = false,
}: {
  node: LineageNode;
  current?: string;
  label?: string;
  primary?: boolean;
}) {
  const options = fullPageLink(node, current);
  if (!options) return null;
  return (
    <Link
      {...options}
      className={`mb-button lineage-full-page${primary ? " primary" : ""}`}
    >
      {label}
      <ArrowRight aria-hidden="true" size={14} strokeWidth={2} />
    </Link>
  );
}

export function InspectNode({
  node,
  view,
}: {
  node: LineageNode;
  view?: ModelView;
}) {
  const viewer = useQuery(meQuery);
  const page = useParams({ strict: false });
  const columns = node.columns ?? [];
  const rawParent = node.table?.id.startsWith("raw_table:") === true;
  const model =
    node.node_kind === "dbt_model"
      ? node.name
      : node.table?.id.startsWith("dbt_model:")
        ? node.table.name
        : undefined;
  return (
    <div className="lineage-inspect">
      <FullPageLink node={node} current={page.node} />
      {node.node_kind === "dbt_model" &&
        (!view || view === "documentation") && (
          <section aria-label="Model documentation">
            <h2 className="section-title">Documentation</h2>
            <p className="text-meta text-ink-muted">
              {node.layer} · {node.materialization ?? "dbt model"}
            </p>
            <ModelManifest manifest={node.manifest} />
            <div className="lineage-prose mt-2 max-w-(--measure) space-y-2">
              <ReactMarkdown
                components={{ h1: "h3", h2: "h3" }}
                allowedElements={[
                  "p",
                  "strong",
                  "em",
                  "code",
                  "pre",
                  "ul",
                  "ol",
                  "li",
                  "blockquote",
                  "h1",
                  "h2",
                  "h3",
                  "h4",
                ]}
                unwrapDisallowed
                skipHtml
              >
                {node.documentation ??
                  node.description ??
                  "No description has been published for this model."}
              </ReactMarkdown>
            </div>
          </section>
        )}
      {(!view || view === "sql") && node.source_url && (
        <a
          className="link mt-2 inline-block"
          href={node.source_url}
          target="_blank"
          rel="noreferrer"
        >
          View project SQL on GitHub
        </a>
      )}
      {node.table && (
        <Link
          className="link"
          to="/catalog/lineage/$node"
          params={{ node: node.table.id }}
          search={(previous) => ({
            ...previous,
            level: "models",
            view: rawParent ? "columns" : previous.view,
            compare: undefined,
          })}
        >
          {rawParent ? "Open raw table" : "Open model"} ·{" "}
          <ReadableName value={node.table.name} />
        </Link>
      )}
      {(view === "columns" || (!view && columns.length > 0)) && (
        <ModelColumns node={node} profiling={view === "columns"} />
      )}
      {view === "tests" && node.node_kind === "dbt_model" && (
        <ModelTestsTab key={node.id} name={node.name} />
      )}
      {node.table &&
        Boolean(
          node.policy_tags?.length || node.policy_tags_lineage_untagged?.length,
        ) && (
          <section aria-label="Column policy tags" className="mt-2">
            <PolicyTags
              tags={node.policy_tags}
              fallback={node.policy_tags_fallback}
              unfit={node.policy_tags_unfit}
              lineage={node.policy_tags_lineage_untagged}
            />
          </section>
        )}
      {view === "preview" && (
        <>
          <ModelPreview
            name={node.name}
            columns={node.columns}
            materialization={node.materialization}
          />
          <div className="mt-8">
            <ModelColumns node={node} profiling />
          </div>
        </>
      )}
      {view === "sql" && <ModelSql key={node.id} name={node.name} />}
      {!view &&
        model &&
        !node.source_url &&
        (node.from_template || viewer.data?.kind === "anonymous") && (
          <TemplateSource
            key={model}
            model={model}
            column={node.node_kind === "dbt_column" ? node.name : undefined}
          />
        )}
    </div>
  );
}
