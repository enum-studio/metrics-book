import { partNames } from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { brandQuery } from "../../../shell/brand";
import { Loading } from "../../../shell/states";
import { cssString, issuedOn, usePrintMode } from "../../print-mode";
import { partSource, useBlockRead } from "../../page-read";
import { BlockFailure } from "../state";
import type { BlockProps } from "../types";
import { statementData, statementQuery } from "./data";
import "./statement.css";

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
  if (!label.data) return <Loading what="the entity name" />;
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

/** The brand's line at the foot of every printed page, in the page box the print rules leave beside the page number. */
function PrintFooter({ size }: { size: string }) {
  const { data: brand } = useQuery(brandQuery);
  if (brand === undefined || brand.statementFooter === "") return null;
  return (
    <style>{`@page statement-${size} { @bottom-left { content: ${cssString(brand.statementFooter)}; font-size: 8pt; color: var(--mb-ink-secondary); } }`}</style>
  );
}

function StatementHeader({
  size,
  title,
  range,
  facts,
}: ReturnType<typeof statementData>) {
  const print = usePrintMode();
  return (
    <header
      data-statement-size={size}
      className="statement border-b border-border pb-4"
    >
      <h2 className="text-title">{title}</h2>
      <p className="text-ink-secondary">
        <time dateTime={range.start}>{range.start}</time>
        {" to "}
        <time dateTime={range.end}>{range.end}</time>
      </p>
      {facts.length > 0 && (
        <p data-statement-facts className="text-ink-secondary">
          {facts.map((fact) => `${fact.label}: ${fact.value}`).join(" · ")}
        </p>
      )}
      {print !== null && <Issued />}
      {print !== null && <PrintFooter size={size} />}
    </header>
  );
}
