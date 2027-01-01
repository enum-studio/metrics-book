import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo } from "react";
import { KeepsItsOwn } from "../../pages/block-address";
import { BLOCKS } from "../../pages/blocks";
import { PinnedBlock } from "../../pages/content";
import { type Page, shellQuery } from "../../pages/data";
import { OneBlock, useOneBlock } from "../../pages/one-block";
import { PageReadContext } from "../../pages/page-read";
import { usePageFilters } from "../../pages/use-filters";
import { useNameOf } from "../../pages/value-names";
import { usePageViewer } from "../../pages/viewer";
import { AddBlock } from "../../space/add-block";
import { readable } from "../../shell/text";
import { meQuery, useShownTheme } from "../../shell/theme";
import { useSectionOn } from "../../shell/ui";
import { blockLink } from "../block-link";
import {
  type AskAnswer,
  limitedFor,
  MADE_PLACE,
  madeReadQuery,
  rateAnswer,
} from "./data";
import { AnswerHead, MetricLink } from "./parts";
import { readAs } from "./words";

// An answer that is a block: one a page has, drawn as Your space draws a kept
// one, or a new one, drawn by the same frame and template as any page's
// (docs/specs/2026-12-23-ask-in-search.md, decisions 2, 7 and 8).

type Props = { answer: AskAnswer; onClose: () => void };

export default function Drawn(props: Props) {
  return props.answer.outcome === "found" ? (
    <Found {...props} />
  ) : (
    <Made {...props} />
  );
}

/** How the question was read. Never folded and never cut: it is what a person checks. */
function ReadAs({
  answer,
  period,
  steppedBack,
}: {
  answer: AskAnswer;
  period: string | undefined;
  /** Why the numbers drawn are not of the period's name. */
  steppedBack: string | undefined;
}) {
  const nameOf = useNameOf();
  return (
    <>
      <p className="mt-1 text-meta break-words text-ink-secondary" data-read-as>
        Read as: {readAs(answer, period, nameOf)}
      </p>
      {steppedBack !== undefined && answer.read_as?.dated !== "none" && (
        <p data-stepped-back className="m-0 text-meta text-ink-muted">
          {steppedBack}
        </p>
      )}
    </>
  );
}

function Part({ banner }: Pick<AskAnswer, "banner">) {
  if (!banner) return null;
  return (
    <div className="mb-notice mt-3" role="status">
      <strong>{banner.heading}</strong>
      {banner.lines.map((line) => (
        <span key={line} className="block">
          {line}
        </span>
      ))}
    </div>
  );
}

function Rating({ id }: { id: string }) {
  const rate = useMutation({
    mutationFn: (right: boolean) => rateAnswer(id, right),
  });
  if (rate.isSuccess)
    return (
      <p className="mt-3 text-ink-secondary" role="status">
        Noted. Your question&apos;s text is not kept.
      </p>
    );
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <span className="text-ink-secondary">Is this what you asked for?</span>
      {([true, false] as const).map((right) => (
        <button
          key={String(right)}
          type="button"
          className="mb-button"
          disabled={rate.isPending}
          onClick={() => {
            rate.mutate(right);
          }}
        >
          {right ? "Yes" : "No"}
        </button>
      ))}
      {rate.isError && (
        <span role="alert" className="text-meta text-worse">
          That was not saved. Try again.
        </span>
      )}
    </div>
  );
}

function Actions({ children }: { children: ReactNode }) {
  return <div className="mt-2 flex flex-wrap gap-2">{children}</div>;
}

function Found({ answer, onClose }: Props) {
  const { page: path = "", place = "", key = "", id } = answer;
  const shell = useQuery(shellQuery).data;
  // As on the page itself: only a person has a space, so an open demo's
  // visitor is not offered one.
  const person = useQuery(meQuery).data?.kind === "person";
  const space = useSectionOn("saved") && person;
  // The page at the block, with what was asked already set. The block here
  // is drawn from the same address, so it is the one the link opens.
  const link = useMemo(
    () =>
      blockLink(
        {
          path,
          place,
          key,
          ...(answer.opens && { opens: answer.opens }),
          filters: answer.filters ?? [],
          period: answer.period ?? null,
          compare: answer.compare ?? null,
        },
        shell?.filters,
      ),
    [answer, path, place, key, shell?.filters],
  );
  const one = useOneBlock(path, place, link.search);
  const { page, own, open, values } = one;
  const title = page.data?.title;
  const dated = page.data?.filter_definitions?.some(
    ({ kind }) => kind === "period",
  );
  const [entry] = Object.keys(
    page.data?.sections[Number(place.split(".")[0])]?.blocks[
      Number(place.split(".")[1])
    ] ?? {},
  );
  return (
    <>
      <AnswerHead onClose={onClose}>
        <span className="font-semibold">Already on a page</span>
        {title !== undefined && (
          <span className="text-ink-secondary"> · {title}</span>
        )}
      </AnswerHead>
      <ReadAs
        answer={answer}
        period={dated ? values?.period : undefined}
        steppedBack={open === undefined ? values?.steppedBack : undefined}
      />
      <Part banner={answer.banner} />
      <div className="mt-3" data-mb-page="">
        {open === undefined ? (
          <OneBlock one={one} name="the chart" />
        ) : (
          <p className="text-ink-secondary">
            Its page needs a {readable(open.name).toLowerCase()} first. Open it
            to choose one.
          </p>
        )}
      </div>
      <Actions>
        <Link {...link} className="mb-button">
          {title === undefined ? "Open its page" : `Open on ${title}`}
        </Link>
        {space && entry !== undefined && open === undefined && (
          <AddBlock
            page={path}
            place={place}
            name={entry}
            filters={own}
            needs={
              page.data?.filter_definitions?.some(
                ({ needed }) => needed !== undefined,
              ) === true
            }
            inWords
          />
        )}
      </Actions>
      {id !== undefined && <Rating id={id} />}
    </>
  );
}

function Made({ answer, onClose }: Props) {
  const { selection, block, period = null, compare = null, id } = answer;
  if (selection === undefined || block === undefined)
    throw new Error("A made answer names no block.");
  const viewer = usePageViewer(true);
  const theme = useShownTheme();
  const shell = useQuery(shellQuery).data;
  // The project's own period and comparison, and for a pivot, which takes no
  // limit of its own, the filters its values are: as the api reads it.
  const { page, asked, shown } = useMemo(() => {
    const narrowing = selection.kind === "pivot" ? selection.values : [];
    const definitions = (shell?.filters ?? []).filter(
      ({ kind, dimension }) =>
        kind === "period" ||
        kind === "compare" ||
        narrowing.some(({ field }) => field === dimension),
    );
    const { search } = blockLink(
      {
        path: "",
        place: MADE_PLACE,
        key: "",
        filters: narrowing,
        period,
        compare,
      },
      definitions,
    );
    return {
      asked: search,
      shown: definitions.map(({ name }) => name),
      page: shell && madePage(block, definitions, answer.days ?? shell.days),
    };
  }, [selection, block, period, compare, answer.days, shell]);
  const values = usePageFilters(asked, shown, page?.days);
  const read = useMemo(
    () =>
      madeReadQuery(
        {
          ...selection,
          values: selection.values.map(({ field, values: of }) => ({
            field,
            values: of,
          })),
          period,
          compare,
        },
        viewer ?? null,
      ),
    [selection, period, compare, viewer],
  );
  const { data: limited } = useQuery({
    ...read,
    select: limitedFor,
    enabled: viewer !== undefined,
  });
  const readAsLine = (
    <ReadAs
      answer={answer}
      period={values?.period}
      // A limited figure shows no number to explain.
      steppedBack={limited ? undefined : values?.steppedBack}
    />
  );
  if (limited)
    return (
      <>
        <AnswerHead onClose={onClose}>
          <span className="font-semibold">This figure is limited for you.</span>
        </AnswerHead>
        {readAsLine}
        <Actions>
          {selection.metrics.map((name) => (
            <MetricLink key={name} name={name} verb="Open" />
          ))}
        </Actions>
        <details className="mt-3 text-ink-secondary">
          <summary className="cursor-pointer">Why?</summary>
          <p>{limited}</p>
        </details>
      </>
    );
  return (
    <>
      <AnswerHead onClose={onClose}>
        <span className="font-semibold">
          Made for this question. Nobody has reviewed it.
        </span>
      </AnswerHead>
      {readAsLine}
      <Part banner={answer.banner} />
      <div className="mt-3">
        {page !== undefined && values !== undefined && (
          <KeepsItsOwn>
            <PageReadContext.Provider value={read}>
              <PinnedBlock
                page={page}
                place={MADE_PLACE}
                filters={values}
                theme={theme}
                blocks={BLOCKS}
              />
            </PageReadContext.Provider>
          </KeepsItsOwn>
        )}
      </div>
      {answer.page_block !== undefined && (
        <Actions>
          <CopyBlock yaml={answer.page_block} />
        </Actions>
      )}
      {id !== undefined && <Rating id={id} />}
    </>
  );
}

/**
 * The page a new block is drawn on: it alone, with no export and no file
 * (decision 7).
 */
const madePage = (
  block: Record<string, unknown>,
  definitions: NonNullable<Page["filter_definitions"]>,
  days: Page["days"],
): Page => ({
  days,
  path: "",
  title: "",
  family: null,
  subtitle: "",
  kind: "dashboard",
  // Nothing here lays a page out: a pinned block reads no part of it.
  layout_definition: {
    name: "standard",
    widths: {},
  } as Page["layout_definition"],
  parameter: null,
  filter_definitions: definitions,
  filters: definitions.map(({ name }) => name),
  sections: [{ blocks: [block] }] as Page["sections"],
  exports: [],
  csv: false,
});

function CopyBlock({ yaml }: { yaml: string }) {
  const { reset, ...copy } = useMutation({
    mutationFn: () => navigator.clipboard.writeText(yaml),
  });
  useEffect(() => {
    if (!copy.isSuccess) return;
    const timer = setTimeout(reset, 2000);
    return () => {
      clearTimeout(timer);
    };
  }, [copy.isSuccess, reset]);
  return (
    <>
      <button
        type="button"
        className="mb-button"
        title="For whoever maintains the pages, or their agent"
        onClick={() => {
          copy.mutate();
        }}
      >
        {copy.isSuccess ? "Copied" : "Copy as page block"}
      </button>
      {copy.isError && (
        <span role="alert" className="self-center text-meta text-worse">
          Could not copy. Allow the clipboard and try again.
        </span>
      )}
    </>
  );
}
