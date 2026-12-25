import { useQuery } from "@tanstack/react-query";
import { useContext, type ReactNode } from "react";
import { treeQuery } from "../api/catalog";
import { words } from "../catalog/formula/formula";
import { MetricLink } from "../catalog/metric/sheet-link";
import { AboutTitle } from "../shell/about-title";
import { ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { KindLink } from "../shell/ui";
import { inputsOf, metricRef } from "./blocks/types";
import type { Page } from "./data";
import { ShortText } from "../catalog/short-text";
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
function Row({
  answers,
  within = false,
}: {
  answers: Answers;
  /** Under a block's name, where it is no row of the panel's own. */
  within?: boolean;
}) {
  const question = answers.find(
    ({ section, origin }) => section === "question" && origin === "core",
  );
  const rest = answers.filter((answer) => answer !== question);
  return (
    <div
      data-about-row={within ? undefined : true}
      className={within ? "pb-1" : "border-t border-border py-4"}
    >
      {question !== undefined &&
        (within ? (
          <p className="text-balance text-ink-secondary">{question.text}</p>
        ) : (
          <h3 className="mb-2 font-medium text-balance text-ink">
            {question.text}
          </h3>
        ))}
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
    </div>
  );
}

/**
 * The blocks that say which questions they answer, in the page's order, each
 * under its title or, without one, its section's. Blocks under one name stand
 * together.
 */
function asked({
  sections,
}: Pick<Page, "sections">): { name: string; answers: Answers[] }[] {
  const named = new Map<string, Answers[]>();
  for (const section of sections)
    for (const block of section.blocks)
      for (const inputs of Object.values(block)) {
        const { title, about } = inputsOf(inputs);
        if (!Array.isArray(about) || about.length === 0) continue;
        const name =
          typeof title === "string" ? title : (section.title ?? "Untitled");
        const held = named.get(name) ?? [];
        named.set(name, [...held, ...(about as Answers[])]);
      }
  return [...named].map(([name, answers]) => ({ name, answers }));
}

/** What each chart and table answers, where one of them says it. */
function Blocks({ page }: { page: Pick<Page, "sections"> }) {
  const blocks = asked(page);
  if (blocks.length === 0) return null;
  return (
    <Part title="Charts and tables">
      {blocks.map(({ name, answers }) => (
        <section
          key={name}
          data-about-block
          className="pt-3 first-of-type:pt-0"
        >
          <h4 className="mb-1 font-medium text-ink">{name}</h4>
          {answers.map((each, index) => (
            <Row key={index} answers={each} within />
          ))}
        </section>
      ))}
    </Part>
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
                <p className="text-ink-secondary">
                  <ShortText text={summary} />
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Part>
  );
}

function AboutPage({ page, subtitle }: { page: Told; subtitle: string }) {
  const through =
    page.data_freshness === undefined
      ? null
      : throughOf(page.data_freshness.inputs);
  return (
    <div data-about>
      <h2 className="mb-4 text-heading">{page.title}</h2>
      {subtitle !== "" && <p className="mb-4 text-ink-secondary">{subtitle}</p>}
      {page.about.map((answers, index) => (
        <Row key={index} answers={answers} />
      ))}
      <Blocks page={page} />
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
    <AboutTitle
      name={page.title}
      tip="What this report is for"
      about={<AboutPage page={{ ...page, about }} subtitle={subtitle ?? ""} />}
    >
      {children}
    </AboutTitle>
  );
}
