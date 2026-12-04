import { partNames } from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { Loading } from "../../../shell/states";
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

function StatementHeader({
  size,
  title,
  range,
}: ReturnType<typeof statementData>) {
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
    </header>
  );
}
