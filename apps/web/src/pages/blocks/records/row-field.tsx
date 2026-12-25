/**
 * A row of a dimension, searched through the query every block uses, so the person
 * is offered only rows they may see. The api checks the key again at the press.
 */
import { entitiesAql } from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { useDeferredValue, useState, type ReactNode } from "react";
import { ApiError } from "../../../api/client";
import { runQuery } from "../../data";
import { cellText } from "../../narrowing";
import type { Action } from "./data";
import { PickList } from "./pick-list";

type Field = Action["fields"][number];

export function RowField({
  field,
  legend,
  children,
}: {
  field: Field;
  legend: ReactNode;
  children?: ReactNode;
}) {
  const [search, setSearch] = useState("");
  const sought = useDeferredValue(search);
  const { of = "", label = null, datasets: [dataset] = [] } = field;
  const rows = useQuery({
    queryKey: ["pages", "row-field", dataset, of, label, sought],
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ client, signal }) => {
      if (dataset === undefined) return { picks: [], masked: false };
      const answer = await runQuery(
        client,
        signal,
        dataset,
        entitiesAql(of, label),
        {
          filters:
            sought === ""
              ? []
              : [
                  {
                    field: label ?? of,
                    operator: "contains",
                    values: [sought],
                  },
                ],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      );
      const masked = (column: string) =>
        answer.masked_fields?.some((each) => each.field === column) === true;
      const { fields, records } = answer.result;
      const picks = new Map<string, string>();
      for (const record of records) {
        const value = cellText(record[fields.indexOf("entity_key")]) ?? "";
        const named = masked("entity_name")
          ? null
          : cellText(record[fields.indexOf("entity_name")]);
        if (value !== "" && !picks.has(value)) picks.set(value, named || value);
      }
      return {
        // A masked key is no row anybody can pick.
        masked: masked("entity_key"),
        picks: masked("entity_key")
          ? []
          : [...picks].map(([value, name]) => ({ value, label: name })),
      };
    },
  });
  return (
    <PickList
      name={field.name}
      legend={legend}
      required={field.required}
      picks={rows.data?.picks ?? []}
      search={search}
      onSearch={setSearch}
      status={
        rows.isPending ? (
          <p role="status" className="text-ink-secondary">
            Loading rows
          </p>
        ) : rows.error !== null ? (
          <p role="alert" className="text-worse">
            {rows.error instanceof ApiError
              ? rows.error.message
              : "The rows could not be read."}
          </p>
        ) : rows.data.picks.length === 0 ? (
          <p role="status" className="text-ink-secondary">
            {rows.data.masked
              ? "You see this key masked, so you cannot pick a row."
              : "No rows to choose from."}
          </p>
        ) : null
      }
    >
      {children}
    </PickList>
  );
}
