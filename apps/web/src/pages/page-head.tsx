import { formatResultCell, formatValue } from "@metrics-book/charts";
import {
  HEADER_BLOCK,
  headerDimensions,
  headerLabel,
  headerOf,
  headerQuery,
  partNames,
  type HeaderFact,
  type PageHeader,
} from "@metrics-book/charts/page-queries";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode } from "react";
import { api, read } from "../api/client";
import { brandQuery } from "../shell/brand";
import { MASKED_VALUE, maskedValueTitle } from "../shell/policy-tags";
import { readable, sentence } from "../shell/text";
import { PageTitle } from "./about";
import { tileQuery } from "./blocks/data";
import { figureSource, isHidden } from "./blocks/guide/value";
import { scopedInput } from "./blocks/types";
import { pageRead, type Page } from "./data";
import { entityHead, type EntityParameter, useEntityName } from "./entity";
import type { PageFilters } from "./filters";
import {
  BlockIdContext,
  pagePart,
  partSource,
  readKeyed,
  useBlockRead,
  type PartSource,
} from "./page-read";
import { usePageMetricRead, usePageViewer } from "./viewer";
import "./page-head.css";

type Cell = {
  value: unknown;
  /** The entity has more than one value here, so no one answer to show. */
  several: boolean;
  type: string | null;
  /** The tags that mask it for this reader, each with what is shown instead. */
  masked: Parameters<typeof maskedValueTitle>[0];
};

/** The open entity's name and the header's dimensions, from the page read or on its own. */
const entityFactsQuery = (
  header: PageHeader,
  parameter: EntityParameter & { value: string },
  filters: PageFilters,
  source?: PartSource,
) =>
  queryOptions({
    ...readKeyed(["pages", "header", header, parameter, filters.input], source),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const dimensions = headerDimensions(header);
      const label = headerLabel(header, parameter);
      const answer =
        source === undefined
          ? await pageRead(client, signal, () =>
              read(
                api.POST("/api/v1/query", {
                  signal,
                  body: {
                    dataset: header.dataset,
                    ...headerQuery(parameter.dimension, label, dimensions),
                    input: scopedInput(filters.input, parameter),
                  },
                }),
              ),
            )
          : await pagePart(client, source, partNames.entity, signal);
      const { fields, records } = answer.result;
      const cell = (alias: string): Cell => {
        const values = records.map(
          (record): unknown => record[fields.indexOf(alias)],
        );
        return {
          value: values[0] ?? null,
          several:
            new Set(values.map((value) => JSON.stringify(value))).size > 1,
          type:
            answer.columns.find((column) => column.name === alias)
              ?.semantic_type ?? null,
          masked: (answer.masked_fields ?? []).flatMap(
            ({ field, tag, mask }) => (field === alias ? [{ tag, mask }] : []),
          ),
        };
      };
      return {
        name: label === null ? null : cell("entity_name"),
        cells: new Map(
          dimensions.map((dimension, index) => [
            dimension,
            cell(`value_${String(index)}`),
          ]),
        ),
      };
    },
  });

const written = ({ value, type, several }: Cell): string => {
  if (several) return "Several";
  if (value === null || value === undefined) return "";
  const shown = formatResultCell(
    value,
    type === null ? undefined : { semantic_type: type },
  );
  return typeof shown === "string" ? shown : JSON.stringify(shown);
};

function Masked({ cell, children }: { cell: Cell; children: ReactNode }) {
  if (cell.masked.length === 0) return children;
  const title = maskedValueTitle(cell.masked);
  return (
    <span className={MASKED_VALUE} title={title} data-masked-value>
      <span className="sr-only">{title}</span>
      {children ?? <span aria-hidden="true" className="inline-block w-6" />}
    </span>
  );
}

/** A metric of the header: its value for the page's period and filters, as its tile would show it. */
function MetricFact({
  fact,
  filters,
  parameter,
}: {
  fact: Extract<HeaderFact, { metric: string }>;
  filters: PageFilters;
  parameter: Page["parameter"];
}) {
  const ref = { metric: fact.metric, dataset: fact.dataset };
  const brand = useQuery(brandQuery);
  const viewer = usePageViewer(true);
  const descriptor = usePageMetricRead(viewer, ref);
  const block = useBlockRead();
  const query = tileQuery(
    ref,
    { ...filters, comparison: null },
    parameter,
    false,
    descriptor ?? undefined,
    figureSource(block ?? undefined, ref),
  );
  const { data, error } = useQuery(
    descriptor === null || block === null
      ? { ...query, enabled: false }
      : query,
  );
  const label = fact.label ?? data?.label ?? sentence(fact.metric);
  return (
    <Fact label={label}>
      {error !== null ? (
        <span className="text-ink-muted">
          {isHidden(error) ? "Not visible to you" : "Not available right now"}
        </span>
      ) : data === undefined || brand.data === undefined ? (
        <Waiting />
      ) : (
        <span className="tabular-nums">
          {data.value === null
            ? "No value"
            : formatValue(data.value, data.format, brand.data)}
        </span>
      )}
    </Fact>
  );
}

const Waiting = () => (
  <span data-loading className="page-fact-wait">
    <span className="sr-only">Loading</span>
  </span>
);

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="page-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

type HeadProps = {
  page: Page;
  filters: PageFilters;
  /** Opens the entity's picker, on the live page. */
  entity: ReactNode;
  /** The (?)'s opening words, where the subtitle has no line of its own. */
  lead: string | undefined;
  /** Links work here: an export and a picture draw the words alone. */
  live: boolean;
  /** A printed statement names the entity itself, under the page's own title. */
  named: boolean;
};

/**
 * The top of an entity page: what page this is, small, with the way back to
 * the list; the entity's own name as the title; and the facts its `header`
 * names on one line.
 */
export function EntityHead(props: HeadProps) {
  const header = headerOf(props.page);
  return (
    <BlockIdContext.Provider value={HEADER_BLOCK}>
      {header === undefined ? (
        <Head {...props} facts={null} />
      ) : (
        <HeadWithFacts {...props} header={header} />
      )}
    </BlockIdContext.Provider>
  );
}

function HeadWithFacts({
  header,
  ...props
}: HeadProps & { header: PageHeader }) {
  const { page, filters } = props;
  const block = useBlockRead();
  const parameter = page.parameter ?? { name: "", dimension: "", value: "" };
  const query = entityFactsQuery(
    header,
    parameter,
    filters,
    partSource(block ?? undefined, partNames.entity),
  );
  const { data, error } = useQuery(
    block === null ? { ...query, enabled: false } : query,
  );
  const status =
    header.status === undefined ? undefined : data?.cells.get(header.status);
  const shown = (fact: Extract<HeaderFact, { dimension: string }>) => {
    if (error !== null)
      return (
        <span className="text-ink-muted">
          {isHidden(error) ? "Not visible to you" : "Not available right now"}
        </span>
      );
    const cell = data?.cells.get(fact.dimension);
    if (cell === undefined) return <Waiting />;
    return <Masked cell={cell}>{written(cell) || "None"}</Masked>;
  };
  return (
    <Head
      {...props}
      name={
        data?.name == null || data.name.several || data.name.masked.length > 0
          ? undefined
          : written(data.name) || undefined
      }
      status={
        status !== undefined && (written(status) !== "" || status.masked[0]) ? (
          <Masked cell={status}>
            <span
              data-page-status
              className="page-status"
              title={sentence(header.status?.split(".").at(-1) ?? "")}
            >
              {readable(written(status))}
            </span>
          </Masked>
        ) : undefined
      }
      facts={
        header.facts.length === 0 ? null : (
          <dl className="page-facts" data-page-facts>
            {header.facts.map((fact) =>
              "dimension" in fact ? (
                <Fact
                  key={fact.dimension}
                  label={
                    fact.label ??
                    sentence(fact.dimension.split(".").at(-1) ?? fact.dimension)
                  }
                >
                  {shown(fact)}
                </Fact>
              ) : (
                <MetricFact
                  key={`${fact.dataset}.${fact.metric}`}
                  fact={fact}
                  filters={filters}
                  parameter={page.parameter}
                />
              ),
            )}
          </dl>
        )
      }
    />
  );
}

function Head({
  page,
  entity,
  lead,
  live,
  named,
  name,
  status,
  facts,
}: HeadProps & { name?: string; status?: ReactNode; facts: ReactNode }) {
  const known = useEntityName(page.parameter);
  const key = page.parameter?.value ?? "";
  const title = name ?? known;
  // A tab of the entity is named by the tab that is open, so the line above
  // the name is the page the tabs belong to.
  const kind = page.family?.title ?? page.title;
  if (!named)
    return (
      <>
        <div className="page-title-line">
          <h1 className="page-title">{kind}</h1>
          {status}
        </div>
        {facts}
      </>
    );
  return (
    <>
      <p className="page-crumb">
        {live && page.list !== undefined ? (
          <Link
            to="/pages/$"
            params={{ _splat: page.list.path }}
            title={`Back to ${page.list.title}`}
            activeProps={{}}
          >
            {kind}
          </Link>
        ) : (
          kind
        )}
      </p>
      <div className="page-title-line">
        <PageTitle page={page} subtitle={lead}>
          <h1
            className="page-title"
            data-entity-title={entityHead(page.path) || undefined}
            data-waiting={title === undefined ? "" : undefined}
            title={key}
          >
            {title ?? key}
          </h1>
          {entity}
        </PageTitle>
        {status}
      </div>
      {facts}
    </>
  );
}
