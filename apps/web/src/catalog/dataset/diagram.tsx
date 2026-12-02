import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { DataRow, DataTable } from "../../shell/data-table";
import { PolicyTags } from "../../shell/policy-tags";
import { fieldType, readable, sentence } from "../../shell/text";
import {
  LABEL,
  WIDTH,
  cardRows,
  joinPath,
  layout,
  routeJoins,
  rowsFor,
} from "./layout";
import type { Dataset, Model } from "./queries";

type Join = Dataset["relationships"][number];
type Field = Model["fields"][number];
/** Selects a table, or clears it when it is the selected one, and gives focus back to `header`. */
export type Select = (table: string, header: HTMLElement) => void;

export const modelLineage = {
  view: "lineage",
  up: 3,
  down: 0,
  level: "models",
} as const;

const tableLabel = (dataset: Dataset, name: string) => {
  const model = dataset.models.find((each) => each.name === name);
  return model?.label ?? readable(name);
};
const fieldLabel = (dataset: Dataset, end: Join["from"]) => {
  const field = dataset.models
    .find((each) => each.name === end.model)
    ?.fields.find((each) => each.name === end.field);
  return field?.label ?? sentence(end.field);
};
const cardinality = (join: Join) =>
  join.cardinality === "many_to_one" ? "many to one" : "one to one";

/** A join in words from its source table, such as "Dates on Refund date, many to one, inactive". */
export const joinWords = (dataset: Dataset, join: Join) =>
  `${tableLabel(dataset, join.to.model)} on ${fieldLabel(dataset, join.from)}, ${cardinality(join)}${join.active ? "" : ", inactive"}`;

/** "PK" for a primary key, "FK" for another field a join uses, nothing otherwise. */
function keyOf(model: Model, field: Field, joins: readonly Join[]) {
  if (field.primary_key) return "PK";
  return joins.some(
    (join) =>
      (join.from.model === model.name && join.from.field === field.name) ||
      (join.to.model === model.name && join.to.field === field.name),
  )
    ? "FK"
    : null;
}

function KeyBadge({ kind }: { kind: "PK" | "FK" | null }) {
  return kind === null ? (
    <span className="key-badge" aria-hidden="true" />
  ) : (
    <span
      className={`key-badge ${kind === "PK" ? "key-primary" : "key-foreign"}`}
      title={kind === "PK" ? "Primary key" : "Joins on it"}
    >
      {kind}
    </span>
  );
}

/** What the badges and dashes mean, and which joins are inactive, by name. */
export function Legend({ dataset }: { dataset: Dataset }) {
  const inactive = dataset.relationships.filter((join) => !join.active);
  return (
    <div className="diagram-legend text-meta text-ink-secondary">
      <span>
        <KeyBadge kind="PK" /> primary key
      </span>
      <span>
        <KeyBadge kind="FK" /> joins on it
      </span>
      <span>
        <span className="legend-dash" aria-hidden="true" /> inactive join
        {inactive.length > 0 &&
          `: ${inactive
            .map(
              (join) =>
                `${tableLabel(dataset, join.from.model)} to ${tableLabel(dataset, join.to.model)} on ${fieldLabel(dataset, join.from)}`,
            )
            .join("; ")}`}
      </span>
    </div>
  );
}

/** The tables as cards with their keys and join fields, and the joins as lines marked n and 1. */
export function Diagram({
  dataset,
  selected,
  select,
  selectedCard,
  termLink,
}: {
  dataset: Dataset;
  selected: string | undefined;
  select: Select;
  selectedCard: Ref<HTMLElement>;
  termLink: (model: Model, name: string) => ReactNode;
}) {
  const placed = layout(dataset);
  const joins = routeJoins(placed, dataset.relationships);
  return (
    <div
      className="diagram"
      tabIndex={0}
      role="region"
      aria-label="Dataset diagram"
    >
      <svg
        role="group"
        aria-label="Models and joins"
        width={
          Math.max(
            ...placed.map((table) => table.x + WIDTH),
            ...joins.flatMap((join) => join.points.map((point) => point.x)),
          ) + 24
        }
        height={
          Math.max(
            ...placed.map((table) => table.y + table.height),
            ...joins.flatMap((join) => join.points.map((point) => point.y)),
          ) + 24
        }
      >
        {joins.map(({ join, points, start, end }, index) => (
          <g
            key={index}
            aria-hidden="true"
            data-join={`${join.from.model}.${join.from.field}:${join.to.model}.${join.to.field}`}
            className={join.active ? "join" : "join inactive"}
          >
            <title>{`${join.from.model}.${join.from.field} to ${join.to.model}.${join.to.field}: ${join.cardinality.replaceAll("_", " ")}, ${join.active ? "active" : "inactive"}, ${join.direction.replaceAll("_", " ")}`}</title>
            <path d={joinPath(points)} />
            <text x={start.x + LABEL.from} y={start.y + LABEL.baseline}>
              {join.cardinality === "many_to_one" ? "n" : "1"}
            </text>
            {index ===
              joins.findIndex(
                (other) =>
                  other.join.to.model === join.to.model &&
                  other.join.to.field === join.to.field,
              ) && (
              <text x={end.x + LABEL.to} y={end.y + LABEL.baseline}>
                1
              </text>
            )}
          </g>
        ))}
        {placed.map(({ model, rows, x, y, height }) => {
          const { more } = cardRows(model, dataset.relationships);
          const isSelected = selected === model.name;
          const label = model.label ?? readable(model.name);
          return (
            <foreignObject
              key={model.id}
              x={x}
              y={y}
              width={WIDTH}
              height={height}
            >
              <article
                className={`model ${isSelected ? "selected" : ""}`}
                data-model={model.name}
                ref={isSelected ? selectedCard : undefined}
              >
                <button
                  type="button"
                  className="model-heading"
                  aria-pressed={isSelected}
                  onClick={(event) => {
                    select(model.name, event.currentTarget);
                  }}
                >
                  <strong title={model.name}>{label}</strong>
                  <code>{model.name}</code>
                </button>
                {rows.map((field) => (
                  <div
                    key={field.name}
                    className="model-field"
                    data-field={`${model.name}.${field.name}`}
                    title={field.name}
                  >
                    <KeyBadge
                      kind={keyOf(model, field, dataset.relationships)}
                    />
                    <span className="model-field-name">
                      {field.label ?? sentence(field.name)}
                    </span>
                    {field.hidden && (
                      <span className="text-ink-muted">Hidden</span>
                    )}
                    <PolicyTags
                      tags={field.policy_tags}
                      lineage={field.policy_tags_lineage_untagged}
                      compact
                      focusable={false}
                      className="model-tags"
                    />
                    {termLink(model, field.name)}
                    <code>{fieldType(field.type ?? "unknown")}</code>
                  </div>
                ))}
                {more > 0 && (
                  <button
                    type="button"
                    className="model-more"
                    tabIndex={-1}
                    onClick={(event) => {
                      const header =
                        event.currentTarget.parentElement?.querySelector<HTMLElement>(
                          ".model-heading",
                        );
                      select(model.name, header ?? event.currentTarget);
                    }}
                  >
                    {`Show ${String(more)} more ${more === 1 ? "field" : "fields"}`}
                  </button>
                )}
                <Link
                  className="model-lineage"
                  to="/catalog/lineage/$node"
                  params={{ node: model.id }}
                  search={modelLineage}
                >
                  Lineage
                </Link>
              </article>
            </foreignObject>
          );
        })}
      </svg>
    </div>
  );
}

/** Below 768 px: one card per table with its key, its field count and its joins in words. */
export function TableList({
  dataset,
  selected,
  select,
}: {
  dataset: Dataset;
  selected: string | undefined;
  select: Select;
}) {
  return (
    <ul className="table-list" aria-label="Tables">
      {dataset.models.map((model) => {
        const keys = model.fields.filter((field) => field.primary_key);
        const count = rowsFor(model, dataset.relationships, true).length;
        const joins = dataset.relationships.filter(
          (join) => join.from.model === model.name,
        );
        const isSelected = selected === model.name;
        return (
          <li
            key={model.id}
            className={`table-card ${isSelected ? "selected" : ""}`}
            data-table-card={model.name}
          >
            <button
              type="button"
              className="model-heading"
              aria-pressed={isSelected}
              onClick={(event) => {
                select(model.name, event.currentTarget);
              }}
            >
              <strong title={model.name}>
                {model.label ?? readable(model.name)}
              </strong>
              <code>{model.name}</code>
            </button>
            <p className="px-3 text-meta text-ink-muted">
              Key:{" "}
              {keys.length === 0
                ? "none"
                : keys
                    .map((field) => field.label ?? sentence(field.name))
                    .join(", ")}
              {` · ${String(count)} ${count === 1 ? "field" : "fields"}`}
            </p>
            {joins.length > 0 && (
              <ul className="table-card-joins">
                {joins.map((join) => (
                  <li
                    key={`${join.from.field}>${join.to.model}.${join.to.field}`}
                  >
                    <ArrowRight
                      size={13}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <span>{joinWords(dataset, join)}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const JOIN_HEAD = [
  "From",
  { label: "To", className: "primary-cell" },
  { label: "Type", className: "whitespace-nowrap" },
  "Notes",
];

/** The lines in words: one row per join, an inactive one muted. */
export function JoinsTable({ dataset }: { dataset: Dataset }) {
  const joins = dataset.relationships;
  const inactive = joins.filter((join) => !join.active).length;
  const end = (side: Join["from"]) => (
    <span title={`${side.model}.${side.field}`}>
      {tableLabel(dataset, side.model)} · <code>{side.field}</code>
    </span>
  );
  return (
    <section>
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
        <h2 className="section-title">
          Joins{" "}
          <span className="text-meta font-normal text-ink-muted">
            {joins.length}
          </span>
        </h2>
        {joins.length > 0 && (
          <span className="text-meta text-ink-muted">
            {joins.length - inactive} active, {inactive} inactive
          </span>
        )}
      </div>
      {joins.length === 0 ? (
        <p className="text-ink-muted">This dataset has no joins.</p>
      ) : (
        <DataTable label="Joins" head={JOIN_HEAD}>
          {joins.map((join) => (
            <DataRow
              key={`${join.from.model}.${join.from.field}>${join.to.model}.${join.to.field}`}
              className={join.active ? undefined : "join-inactive"}
              cells={[
                end(join.from),
                end(join.to),
                sentence(cardinality(join)),
                [
                  ...(join.active
                    ? []
                    : ["Inactive: used only by a metric that asks for it"]),
                  ...(join.direction === "two_way"
                    ? ["Filters both ways"]
                    : []),
                ].join(" · "),
              ]}
            />
          ))}
        </DataTable>
      )}
    </section>
  );
}
