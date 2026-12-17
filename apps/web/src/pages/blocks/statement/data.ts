import { queryOptions } from "@tanstack/react-query";
import { api, ApiError, read } from "../../../api/client";
import {
  partNames,
  statementFacts,
  statementLabel,
  statementQuery as statementAql,
} from "@metrics-book/charts/page-queries";
import { sentence } from "../../../shell/text";
import { pageRead } from "../../data";
import { pagePart, readKeyed, type PartSource } from "../../page-read";
import { scopedInput, type BlockProps } from "../types";

/** One fact the statement prints under its period, such as `Currency: BHD`. */
/** One fact under the title: its stored value, and the dimension it is a value of. */
export type StatementFact = { label: string; value: string; field: string };

/** The built-in and custom statement headers use the same resolved view. */
export function statementData({ inputs, parameter, filters }: BlockProps) {
  return {
    size: inputs.size === "letter" ? "letter" : "a4",
    title: parameter?.value ?? "Statement",
    range: filters.range,
    facts: [] as StatementFact[],
  };
}

/** A declared display dimension labels the stable entity key through the governed API, or through the page read's `statement` part. */
export const statementQuery = (props: BlockProps, source?: PartSource) =>
  queryOptions({
    ...readKeyed(
      ["pages", "statement", props.inputs, props.parameter, props.filters],
      source,
    ),
    retry: false,
    queryFn: async ({ client, signal }) => {
      const view = statementData(props);
      const { label, dataset } = props.inputs;
      if (label === undefined || props.parameter === null) return view;
      if (!statementLabel(label) || typeof dataset !== "string")
        throw new ApiError(
          422,
          "pages.statement_label",
          "The statement label needs a declared entity dimension and dataset.",
        );
      const answer =
        source === undefined
          ? await pageRead(client, signal, () =>
              read(
                api.POST("/api/v1/query", {
                  signal,
                  body: {
                    dataset,
                    ...statementAql(label, statementFacts(props.inputs.facts)),
                    input: scopedInput(props.filters.input, props.parameter),
                  },
                }),
              ),
            )
          : await pagePart(client, source, partNames.statement, signal);
      if (answer.total_rows > 1)
        throw new ApiError(
          422,
          "pages.statement_label",
          "The statement label must name one value for this entity key.",
        );
      const at = answer.result.fields.indexOf("entity_name");
      const value: unknown = answer.result.records[0]?.[at];
      const facts = statementFacts(props.inputs.facts).flatMap(
        (fact, index): StatementFact[] => {
          const found: unknown =
            answer.result.records[0]?.[
              answer.result.fields.indexOf(`fact_${String(index)}`)
            ];
          return typeof found === "string" && found !== ""
            ? [
                {
                  label: sentence(fact.split(".").at(-1) ?? fact),
                  value: found,
                  field: fact,
                },
              ]
            : [];
        },
      );
      return {
        ...view,
        title: typeof value === "string" && value !== "" ? value : view.title,
        facts,
      };
    },
  });
