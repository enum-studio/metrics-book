import { Link } from "@tanstack/react-router";
import { ReadableName } from "../../shell/page";
import { sentence } from "../../shell/text";
import type { Carrier } from "./data";

/** A tagged column, field or metric, opening the page that already shows it. */
export function CarrierLink({
  carrier,
  dataset = carrier.datasets[0],
}: {
  carrier: Carrier;
  /** The dataset a field is listed under. */
  dataset?: string;
}) {
  const { kind, id, name, label, parent } = carrier;
  if (kind === "metric")
    return (
      <Link
        to="/catalog/metrics/$dataset/$metric"
        params={{ dataset: parent.name, metric: name }}
        className="link"
      >
        {label ?? sentence(name)}
      </Link>
    );
  if (kind === "dimension" || kind === "measure") {
    const text = label ?? sentence(name);
    return dataset === undefined ? (
      text
    ) : (
      <Link
        to="/catalog/datasets/$name"
        params={{ name: dataset }}
        search={{ table: parent.name }}
        className="link"
      >
        {text}
      </Link>
    );
  }
  return id === null ? (
    <ReadableName value={name} />
  ) : (
    <Link
      to="/catalog/lineage/$node"
      params={{ node: id }}
      search={{ level: "columns" }}
      className="link"
    >
      <ReadableName value={name} />
    </Link>
  );
}

/** The table, model or dataset that holds a carrier. */
export function ParentLink({
  parent,
  dataset,
  className = "link",
}: {
  parent: Carrier["parent"];
  /** The dataset a semantic model is read in. */
  dataset?: string | undefined;
  className?: string;
}) {
  if (parent.kind === "dataset" || dataset !== undefined)
    return (
      <Link
        to="/catalog/datasets/$name"
        params={{ name: dataset ?? parent.name }}
        {...(parent.kind !== "dataset" && { search: { table: parent.name } })}
        className={className}
      >
        {parent.label ?? sentence(parent.name)}
      </Link>
    );
  return (
    <Link
      to="/catalog/lineage/$node"
      params={{ node: parent.id }}
      className={className}
    >
      <ReadableName value={parent.name} />
    </Link>
  );
}
