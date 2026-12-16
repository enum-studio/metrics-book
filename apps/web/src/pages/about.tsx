import { useQuery } from "@tanstack/react-query";
import { CircleHelp } from "lucide-react";
import { useContext, useRef, useState, type ReactNode } from "react";
import { treeQuery } from "../api/catalog";
import { words } from "../catalog/formula/formula";
import { MetricLink } from "../catalog/metric/sheet-link";
import { SideSheet } from "../shell/side-sheet";
import { ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { KindLink } from "../shell/ui";
import { inputsOf, metricRef } from "./blocks/types";
import type { Page } from "./data";
import { throughOf } from "./freshness";
import { Hinted, HintsDrawn, HintText, plainHint } from "./hint";
import { PreviewIdentity } from "./preview-context";

type Answers = NonNullable<Page["about"]>[number];
type Told = Pick<
  Page,
  "title" | "hint" | "header" | "sections" | "data_freshness"
> & {
  about: Answers[];
};

const day = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

type Reference = { dataset: string; metric: string };

/** Every metric the page's header and blocks name, each once, in the page's order. */
function metricsOf({
  header,
  sections,
}: Pick<Page, "header" | "sections">): Reference[] {
  const named = new Map<string, Reference>();
  const read = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(read);
      return;
    }
    const found = metricRef(value);
    if (found !== undefined)
      named.set(`${found.dataset}.${found.metric}`, found);
    // What a hint links is explained there; it is no number of the page.
    for (const [key, entry] of Object.entries(inputsOf(value)))
      if (key !== "hint_metrics" && key !== "where") read(entry);
  };
  read(header?.facts);
  for (const { blocks } of sections) read(blocks);
  return [...named.values()];
}

/**
 * One row of the page's answers. The question is its heading; every other
 * section, the project's own included, stands under its name.
 */
function Row({ answers }: { answers: Answers }) {
  const question = answers.find(
    ({ section, origin }) => section === "question" && origin === "core",
  );
  const rest = answers.filter((answer) => answer !== question);
  return (
    <section data-about-row className="border-t border-border py-4">
      {question !== undefined && (
        <h3 className="mb-2 font-medium text-balance text-ink">
          {question.text}
        </h3>
      )}
      {rest.length > 0 && (
        <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
          {rest.map(({ section, name, text }) => (
            <div key={section} className="contents">
              <dt className="text-ink-secondary">{name}</dt>
              <dd className="m-0 text-ink">{text}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-border py-4">
      <h3 className="mb-2 text-meta text-ink-secondary">{title}</h3>
      {children}
    </section>
  );
}

/** The page's numbers with one line each, as the catalog this reader sees names them. */
function Numbers({ page }: { page: Pick<Page, "header" | "sections"> }) {
  const tree = useQuery(treeQuery);
  const metrics = metricsOf(page);
  if (metrics.length === 0) return null;
  const known = new Map(
    tree.data?.domains.flatMap((domain) =>
      domain.metrics.map((each) => [`${each.dataset}.${each.name}`, each]),
    ),
  );
  const listed = metrics.flatMap(({ dataset, metric }) => {
    const found = known.get(`${dataset}.${metric}`);
    return found === undefined ? [] : [found];
  });
  if (tree.data !== undefined && listed.length === 0) return null;
  return (
    <Part title="Numbers in this report">
      {tree.isError ? (
        <ErrorState
          error={tree.error}
          retry={() => {
            void tree.refetch();
          }}
        />
      ) : tree.data === undefined ? (
        <Loading what="the numbers" />
      ) : (
        <ul className="grid gap-3">
          {listed.map(({ dataset, name, label, summary }) => (
            <li key={`${dataset}.${name}`}>
              <KindLink
                kind="metric"
                values={{ dataset, name }}
                className="link font-medium"
                render={(content) => (
                  <MetricLink
                    dataset={dataset}
                    metric={name}
                    className="link font-medium"
                  >
                    {content}
                  </MetricLink>
                )}
              >
                {label ?? sentence(words(name))}
              </KindLink>
              {summary != null && summary !== "" && (
                <p className="text-ink-secondary">{summary}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Part>
  );
}

function AboutSheet({
  page,
  subtitle = "",
  opener,
  close,
}: {
  page: Told;
  subtitle?: string;
  opener: HTMLElement | null;
  close: () => void;
}) {
  const through =
    page.data_freshness === undefined
      ? null
      : throughOf(page.data_freshness.inputs);
  return (
    <SideSheet
      label={`About ${page.title}`}
      heading="About this report"
      opener={opener}
      onClose={close}
    >
      <div data-about>
        <h2 className="mb-4 text-heading">{page.title}</h2>
        {subtitle !== "" && (
          <p className="mb-4 text-ink-secondary">{subtitle}</p>
        )}
        {page.about.map((answers, index) => (
          <Row key={index} answers={answers} />
        ))}
        {page.hint !== undefined && page.hint.trim() !== "" && (
          <Part title="How to read it">
            <HintText text={page.hint} plain={plainHint(page.hint)} />
          </Part>
        )}
        <Numbers page={page} />
        {through !== null && (
          <p className="border-t border-border pt-4 text-meta text-ink-secondary">
            Data through{" "}
            <time dateTime={through}>{day.format(new Date(through))}</time>
          </p>
        )}
      </div>
    </SideSheet>
  );
}

/**
 * The page's title with one (?) beside it. On a report that says what it is
 * for, it opens a panel with the answers and the page's own hint; on any
 * other page it is the hint. Nothing is drawn where nobody can open it: an
 * export, a printed page, a slide or a preview.
 */
export function PageTitle({
  page,
  subtitle,
  children,
}: {
  /** The page's subtitle, where the (?) is its only place (an app's bar). */
  subtitle?: string;
  page: Pick<
    Page,
    "title" | "hint" | "header" | "sections" | "data_freshness" | "about"
  >;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // Safari leaves a clicked button without focus, so the sheet is told where to return.
  const button = useRef<HTMLButtonElement>(null);
  const drawn = useContext(HintsDrawn);
  const previewed = useContext(PreviewIdentity) !== undefined;
  const { about } = page;
  if (about === undefined || about.length === 0)
    return (
      <Hinted about={page.title} lead={subtitle} hint={page.hint}>
        {children}
      </Hinted>
    );
  if (!drawn || previewed) return children;
  return (
    <div className="hinted">
      {children}
      <span className="hint">
        <button
          ref={button}
          type="button"
          data-hint
          className="hint-button"
          aria-label={`About ${page.title}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          title="What this report is for"
          onClick={() => {
            setOpen(true);
          }}
        >
          <CircleHelp size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </span>
      {open && (
        <AboutSheet
          page={{ ...page, about }}
          subtitle={subtitle}
          opener={button.current}
          close={() => {
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}
