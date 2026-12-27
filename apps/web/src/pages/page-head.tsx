import { formatResultCell, formatValue, valueName } from "@metrics-book/charts";
import {
  fieldRulesOut,
  HEADER_BLOCK,
  headerDimensions,
  headerLabel,
  headerOf,
  headerQuery,
  partNames,
  type HeaderFact,
  type PageHeader,
} from "@metrics-book/charts/page-queries";
import {
  queryOptions,
  useQuery,
  type QueryFunctionContext,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, type ReactNode } from "react";
import { api, read } from "../api/client";
import { brandQuery } from "../shell/brand";
import { dateWords } from "../shell/dates";
import { MASKED_VALUE, maskedValueTitle } from "../shell/policy-tags";
import { readable, sentence } from "../shell/text";
import { PageTitle } from "./about";
import { AppliesHereContext, type AppliesHere } from "./applies-here";
import { tileQuery, type TileSummary } from "./blocks/data";
import { figureSource, isHidden } from "./blocks/guide/value";
import { scopedInput } from "./blocks/types";
import { pageRead, type Page } from "./data";
import { entityHead, type EntityParameter, useEntityName } from "./entity";
import { filtersOfBlock } from "@metrics-book/charts/drawn-refs";
import { planUntil } from "./ends-apart";
import { filtersFor, metricKey, type PageFilters } from "./filters";
import {
  BlockIdContext,
  pagePart,
  partSource,
  readKeyed,
  useBlockRead,
  type PartSource,
} from "./page-read";
import { PagePicture } from "./page-picture";
import { ReachMark, ReachNote, useReach } from "./reach";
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

/**
 * A refusal as data: one fact the reader may not see says so and leaves the
 * page drawn, where a failed query would fail a whole export or preview.
 */
const unlessHidden = async <T,>(reading: Promise<T>): Promise<T | null> => {
  try {
    return await reading;
  } catch (error) {
    if (isHidden(error)) return null;
    throw error;
  }
};

/** A header's metric, as its tile reads it, with a refusal as its data. */
const headerFigureQuery = (...asked: Parameters<typeof tileQuery>) => {
  const [ref, page, parameter, , descriptor, source] = asked;
  const filters = filtersFor(page, [metricKey(ref)]);
  const { queryFn } = tileQuery(...asked);
  const tile = queryFn as (
    context: QueryFunctionContext,
  ) => Promise<TileSummary>;
  return queryOptions({
    ...readKeyed(
      [
        "pages",
        "header-figure",
        ref,
        filters.range,
        filters.input,
        parameter,
        descriptor ?? null,
      ],
      source,
    ),
    retry: false,
    queryFn: (context) => unlessHidden(tile(context)),
  });
};

/**
 * The open entity's name and the header's dimensions, from the page read or on
 * its own. They are the entity's own, so the page's filters do not narrow
 * them. A file gets the same from its page read; a query it sends on its own
 * must carry the export's filters (`exported`).
 */
const entityFactsQuery = (
  header: PageHeader,
  parameter: EntityParameter & { value: string },
  filters: PageFilters,
  exported: boolean,
  source?: PartSource,
) =>
  queryOptions({
    ...readKeyed(
      ["pages", "header", header, parameter, filters.input, exported],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const dimensions = headerDimensions(header);
      const label = headerLabel(header, parameter);
      const answer = await unlessHidden(
        source === undefined
          ? pageRead(client, signal, () =>
              read(
                api.POST("/api/v1/query", {
                  signal,
                  body: {
                    dataset: header.dataset,
                    ...headerQuery(parameter.dimension, label, dimensions),
                    input: scopedInput(
                      exported
                        ? filters.input
                        : { ...filters.input, filters: [] },
                      parameter,
                    ),
                  },
                }),
              ),
            )
          : pagePart(client, source, partNames.entity, signal),
      );
      if (answer === null) return null;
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
        // No row says nothing of the entity: the reader may not see it.
        found: records.length > 0,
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
  if (typeof shown !== "string") return JSON.stringify(shown);
  // A date reads as in the page's tables. A mask can leave a part of one.
  const words = type === "date" ? dateWords([shown], { groups: false }) : null;
  return words?.(shown) ?? shown;
};

function Masked({ cell, children }: { cell: Cell; children: ReactNode }) {
  if (cell.masked.length === 0) return children;
  const title = maskedValueTitle(cell.masked);
  return (
    <span
      className={MASKED_VALUE}
      title={title}
      data-masked-value
      data-mb-sealed=""
    >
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
  const query = headerFigureQuery(
    ref,
    // A fact shows its number alone, so it asks for no days to compare.
    { ...filters, compare: "none", comparison: null, whole: undefined },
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
  // Set against a plan, the number ends on the last complete day and says so.
  const until =
    brand.data &&
    planUntil(filtersFor(filters, [metricKey(ref)]), brand.data.locale);
  const label = fact.label ?? data?.label ?? sentence(fact.metric);
  const reach = useReach();
  return (
    <Fact label={label}>
      {data === null || error !== null ? (
        <Unread hidden={data === null} />
      ) : data === undefined || brand.data === undefined ? (
        <Waiting />
      ) : (
        <>
          <span className="tabular-nums">
            {data.value === null
              ? "No value"
              : formatValue(data.value, data.format, brand.data)}
            {until !== undefined && (
              <span className="text-ink-muted"> {until}</span>
            )}
          </span>
          <ReachMark
            name={label}
            entries={reach(fact.dataset, fact.metric)}
            side="after"
          />
        </>
      )}
    </Fact>
  );
}

const Unread = ({ hidden }: { hidden: boolean }) => (
  <span className="text-ink-muted" data-mb-sealed="">
    {hidden ? "Not visible to you" : "Not available right now"}
  </span>
);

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
  /** A file's page, whose queries all carry the export's filters. */
  exported: boolean;
  /** A filter the page needs is still open: it reads nothing yet. */
  waiting: boolean;
  /** The page's tabs are drawn, so they say which one is open. */
  tabbed: boolean;
  /** A printed statement names the entity itself, under the page's own title. */
  named: boolean;
};

/**
 * The top of an entity page: what page this is, small, with the way back to
 * the list; the entity's own name as the title; the facts its `header` names
 * on one line; and its picture beside them, where the header names one.
 */
export function EntityHead(props: HeadProps) {
  const header = headerOf(props.page);
  return (
    <BlockIdContext.Provider value={HEADER_BLOCK}>
      {header === undefined || props.waiting ? (
        <Head {...props} facts={null} />
      ) : (
        <>
          <HeadWithFacts {...props} header={header} />
          <ReachNote inputs={header.facts} />
        </>
      )}
    </BlockIdContext.Provider>
  );
}

/** The open entity's facts, from the page read's header part. */
function useEntityFacts(
  header: PageHeader,
  page: Page,
  filters: PageFilters,
  exported: boolean,
) {
  const block = useBlockRead();
  const parameter = page.parameter ?? { name: "", dimension: "", value: "" };
  const query = entityFactsQuery(
    header,
    parameter,
    filters,
    exported,
    partSource(block ?? undefined, partNames.entity),
  );
  return useQuery(block === null ? { ...query, enabled: false } : query);
}

/** Reads what the page's tiles apply to with its header, for the blocks below. */
export function EntityApplies({
  children,
  ...props
}: {
  page: Page;
  filters: PageFilters;
  exported: boolean;
  children: ReactNode;
}) {
  const header = headerOf(props.page);
  // The blocks below take their own ids, so the header's reaches only the read.
  return header?.applies === undefined ? (
    children
  ) : (
    <BlockIdContext.Provider value={HEADER_BLOCK}>
      <HeaderApplies {...props} header={header}>
        {children}
      </HeaderApplies>
    </BlockIdContext.Provider>
  );
}

function HeaderApplies({
  page,
  filters,
  exported,
  header,
  children,
}: {
  page: Page;
  filters: PageFilters;
  exported: boolean;
  header: PageHeader;
  children: ReactNode;
}) {
  const { data, error } = useEntityFacts(header, page, filters, exported);
  const appliesHere = useCallback<AppliesHere>(
    (rule) => {
      if (error !== null || data === null) return "unsaid";
      if (data === undefined) return "waiting";
      const cell = data.cells.get(rule.field);
      return cell !== undefined &&
        !cell.several &&
        cell.masked.length === 0 &&
        fieldRulesOut(rule, cell.value) === true
        ? "no"
        : "unsaid";
    },
    [data, error],
  );
  return (
    <AppliesHereContext value={appliesHere}>{children}</AppliesHereContext>
  );
}

/** The entity's name as its header reads it, where it reads one name in the clear. */
const factsName = (data: ReturnType<typeof useEntityFacts>["data"]) =>
  data?.name == null || data.name.several || data.name.masked.length > 0
    ? undefined
    : written(data.name) || undefined;

/**
 * In a picture of an entity page, which entity it shows, as `Partner: Acme`:
 * by the name the page's title gives it, from the same part of the page read.
 */
export function PictureEntity({
  page,
  filters,
}: {
  page: Page;
  filters: PageFilters;
}) {
  const header = headerOf(page);
  return (
    <BlockIdContext.Provider value={HEADER_BLOCK}>
      {header === undefined ? (
        <EntityWords page={page} />
      ) : (
        <HeaderEntityWords page={page} filters={filters} header={header} />
      )}
    </BlockIdContext.Provider>
  );
}

function HeaderEntityWords({
  page,
  filters,
  header,
}: {
  page: Page;
  filters: PageFilters;
  header: PageHeader;
}) {
  const { data } = useEntityFacts(header, page, filters, false);
  return <EntityWords page={page} name={factsName(data)} />;
}

function EntityWords({ page, name }: { page: Page; name?: string }) {
  const known = useEntityName(page.parameter, page.value_names ?? {});
  if (page.parameter === null) return null;
  return `${sentence(page.parameter.name)}: ${name ?? known ?? page.parameter.value}`;
}

function HeadWithFacts({
  header,
  ...props
}: HeadProps & { header: PageHeader }) {
  const { page, filters, exported } = props;
  const names = page.value_names ?? {};
  const { data, error } = useEntityFacts(header, page, filters, exported);
  const status =
    header.status === undefined ? undefined : data?.cells.get(header.status);
  const factFilters = filtersOfBlock(
    "kpi_tiles",
    { metrics: header.facts },
    filters,
  );
  const facts = header.facts.filter(
    (fact) => "metric" in fact || data?.found !== false,
  );
  const picture =
    (image: string, parameter: NonNullable<Page["parameter"]>) =>
    (name: string | undefined) => (
      <PagePicture
        header={header}
        image={image}
        parameter={parameter}
        filters={filters}
        exported={exported}
        name={name}
      />
    );
  const shown = (fact: Extract<HeaderFact, { dimension: string }>) => {
    if (data === null || error !== null)
      return <Unread hidden={data === null} />;
    const cell = data?.cells.get(fact.dimension);
    if (cell === undefined) return <Waiting />;
    return (
      <Masked cell={cell}>
        {(cell.masked.length > 0
          ? written(cell)
          : valueName(written(cell), fact.dimension, names)) ||
          (cell.masked.length > 0 ? undefined : "None")}
      </Masked>
    );
  };
  return (
    <Head
      {...props}
      name={factsName(data)}
      picture={
        header.image === undefined || page.parameter === null
          ? undefined
          : picture(header.image, page.parameter)
      }
      status={
        status !== undefined && (written(status) !== "" || status.masked[0]) ? (
          <span
            data-page-status
            className="page-status"
            title={sentence(header.status?.split(".").at(-1) ?? "")}
          >
            <Masked cell={status}>
              {(status.masked.length > 0
                ? readable(written(status))
                : valueName(written(status), header.status ?? "", names)) ||
                undefined}
            </Masked>
          </span>
        ) : undefined
      }
      facts={
        facts.length === 0 ? null : (
          <dl className="contents" data-page-facts>
            {facts.map((fact, index) =>
              "dimension" in fact ? (
                <Fact
                  key={index}
                  label={
                    fact.label ??
                    sentence(fact.dimension.split(".").at(-1) ?? fact.dimension)
                  }
                >
                  {shown(fact)}
                </Fact>
              ) : (
                <MetricFact
                  key={index}
                  fact={fact}
                  filters={factFilters}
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
  tabbed,
  named,
  name,
  status,
  facts,
  picture,
}: HeadProps & {
  name?: string;
  status?: ReactNode;
  facts: ReactNode;
  /** Draws the entity's picture beside its name. */
  picture?: (name: string | undefined) => ReactNode;
}) {
  const known = useEntityName(page.parameter, page.value_names ?? {});
  const key = page.parameter?.value ?? "";
  const title = name ?? known;
  // Where the tabs say which one is open, the line above the name is the page
  // they belong to.
  const line =
    status === undefined && facts === null ? null : (
      <div className="page-facts">
        {status}
        {facts}
      </div>
    );
  const kind = (tabbed ? page.family?.title : undefined) ?? page.title;
  if (!named)
    return (
      <>
        <div className="page-title-line">
          <h1 className="page-title">{kind}</h1>
        </div>
        {line}
      </>
    );
  return (
    <>
      {picture?.(title)}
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
            data-waiting={live && title === undefined ? "" : undefined}
            title={key}
          >
            {title ??
              valueName(
                key,
                page.parameter?.dimension ?? "",
                page.value_names ?? {},
              )}
          </h1>
          {entity}
        </PageTitle>
      </div>
      {line}
    </>
  );
}
