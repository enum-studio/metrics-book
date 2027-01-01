import { partNames } from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { brandQuery } from "../../../shell/brand";
import {
  cssString,
  issuedOn,
  periodText,
  usePrintMode,
} from "../../print-mode";
import { partSource, useBlockRead } from "../../page-read";
import { BlockFailure } from "../state";
import type { BlockProps } from "../types";
import { statementData, statementQuery } from "./data";
import { usePageNameOf } from "../../value-names";
import "./statement.css";
import { BlockSkeleton } from "../skeleton";

/** A statement identifies the entity and period; the page's sections are its contents. */
export default function Statement(props: BlockProps) {
  return props.inputs.label === undefined ? (
    <StatementHeader {...statementData(props)} />
  ) : (
    <LabeledStatement {...props} />
  );
}

function LabeledStatement(props: BlockProps) {
  const read = useBlockRead();
  const query = statementQuery(
    props,
    partSource(read ?? undefined, partNames.statement),
  );
  const label = useQuery(read === null ? { ...query, enabled: false } : query);
  if (label.error) return <BlockFailure error={label.error} />;
  if (!label.data)
    return <BlockSkeleton what="the entity name" shape="prose" rows={2} />;
  return <StatementHeader {...label.data} />;
}

/** The day a printed statement was issued, in the project's locale, with the zone it is written in. */
function Issued() {
  const { data: brand } = useQuery(brandQuery);
  if (brand === undefined) return null;
  const { date, zone } = issuedOn(new Date(), brand.locale);
  return (
    <p data-statement-issued className="text-ink-secondary">
      Issued {date} ({zone})
    </p>
  );
}

/** A printed statement's period, written as a reader says it. */
function PrintPeriod({ start, end }: { start: string; end: string }) {
  const { data: brand } = useQuery(brandQuery);
  if (brand === undefined) return null;
  return (
    <p data-statement-period className="text-ink-secondary">
      {periodText(start, end, brand.locale)}
    </p>
  );
}

/**
 * The brand's line at the foot of every printed page. The page's content
 * security policy refuses an inline style element, so the text goes in a custom
 * property on the root, set through the style object, and statement.css puts
 * it in the left page box beside the page number.
 */
function PrintFooter() {
  const { data: brand } = useQuery(brandQuery);
  const footer = brand?.statementFooter ?? "";
  useEffect(() => {
    if (footer === "") return;
    const root = document.documentElement;
    root.style.setProperty("--mb-statement-footer", cssString(footer));
    return () => {
      root.style.removeProperty("--mb-statement-footer");
    };
  }, [footer]);
  return null;
}

function StatementHeader({
  size,
  title,
  range,
  facts,
}: ReturnType<typeof statementData>) {
  const print = usePrintMode();
  const nameOf = usePageNameOf();
  return (
    <header
      data-statement-size={size}
      className="statement border-b border-border pb-4"
    >
      <h2 className="text-title">{title}</h2>
      {print === null ? (
        <p className="text-ink-secondary">
          <time dateTime={range.start}>{range.start}</time>
          {" to "}
          <time dateTime={range.end}>{range.end}</time>
        </p>
      ) : (
        <PrintPeriod start={range.start} end={range.end} />
      )}
      {facts.length > 0 && (
        <p data-statement-facts className="text-ink-secondary">
          {facts
            .map((fact) => `${fact.label}: ${nameOf(fact.value, fact.field)}`)
            .join(" · ")}
        </p>
      )}
      {print !== null && <Issued />}
      {print !== null && <PrintFooter />}
    </header>
  );
}
