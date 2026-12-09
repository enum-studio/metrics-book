import { formatValue, type NumberBrand } from "@metrics-book/charts";
import {
  evaluateScenario,
  scenarioInputs,
  type ScenarioInput,
  type ScenarioResult,
  type Value,
} from "@metrics-book/charts/scenario";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { brandQuery } from "../../../shell/brand";
import { DataRow, DataTable } from "../../../shell/data-table";
import { Loading } from "../../../shell/states";
import { pagesSearch } from "../../../url-state";
import { useBlockRead } from "../../page-read";
import { BlockEmpty, BlockFailure } from "../state";
import { inputsOf, type BlockProps } from "../types";
import { ScenarioChart } from "./chart";
import { scenarioDataQuery, type ScenarioData } from "./data";
import "./scenario.css";

/** `currency` names the brand's currency; any other format is a number format. */
const numberFormat = (format: string | null) =>
  format === "currency" ? "[$]#,##0.00" : format;

/** A value as the block shows it: "No value" where a formula has no answer. */
export const shown = (
  value: Value,
  format: string | null,
  brand: NumberBrand,
) => formatValue(value, numberFormat(format), brand);

/** Where a scenario's edits live in the address (D4): `scenario.<section>.<block>.`. */
export const scenarioKey = (place: BlockProps["place"]) =>
  `scenario.${String(place?.section ?? 0)}.${String(place?.block ?? 0)}.`;

/** A reader's edits from the address, by scenario and input: only numbers count. */
export function scenarioEdits(
  search: Readonly<Record<string, unknown>>,
  prefix: string,
): Map<string, Record<string, number>> {
  const edits = new Map<string, Record<string, number>>();
  for (const [key, raw] of Object.entries(search)) {
    if (!key.startsWith(prefix)) continue;
    const [scenario, input, ...rest] = key.slice(prefix.length).split(".");
    const value =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && raw.trim() !== ""
          ? Number(raw)
          : Number.NaN;
    if (!scenario || !input || rest.length || !Number.isFinite(value)) continue;
    edits.set(scenario, { ...edits.get(scenario), [input]: value });
  }
  return edits;
}

function InputField({
  input,
  value,
  edited,
  brand,
  onChange,
}: {
  input: ScenarioInput;
  value: Value;
  edited: boolean;
  brand: NumberBrand;
  onChange: (value: string) => void;
}) {
  return (
    <label className="mb-scenario-input" data-edited={edited || undefined}>
      <span className="mb-scenario-input-label">{input.label}</span>
      <input
        type="number"
        inputMode="decimal"
        value={value ?? ""}
        min={input.min}
        max={input.max}
        step={input.step ?? "any"}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
      <span className="mb-scenario-input-shown">
        {shown(value, input.format, brand)}
      </span>
    </label>
  );
}

function Model({
  data,
  brand,
  prefix,
}: {
  data: ScenarioData;
  brand: NumberBrand;
  prefix: string;
}) {
  const { model, rows, defaults } = data;
  const search = useLocation({ select: (location) => location.search });
  const navigate = useNavigate({ from: "/pages/$" });
  const edits = useMemo(
    () => scenarioEdits(inputsOf(search), prefix),
    [search, prefix],
  );
  const set = (values: Record<string, string | undefined>) => {
    void navigate({
      replace: true,
      search: (previous) => pagesSearch({ ...previous, ...values }),
    });
  };
  const worked = useMemo(
    () =>
      model.scenarios.map((scenario) => {
        const values = scenarioInputs(
          model,
          scenario,
          defaults,
          edits.get(scenario.name),
        );
        return {
          scenario,
          values,
          result: evaluateScenario(model, rows, values),
        };
      }),
    [model, rows, defaults, edits],
  );
  const edited = edits.size > 0;
  const reset = () => {
    set(
      Object.fromEntries(
        Object.keys(inputsOf(search))
          .filter((key) => key.startsWith(prefix))
          .map((key) => [key, undefined]),
      ),
    );
  };
  return (
    <>
      <div className="mb-scenario-head">
        <span className="mb-scenario-modelled">Modelled</span>
        <p className="mb-scenario-note">
          What-ifs worked out in your browser from {rows.length} rows of
          governed data. Changes stay in this page&apos;s address; nothing is
          saved.
        </p>
        <button
          type="button"
          className="mb-scenario-reset"
          disabled={!edited}
          onClick={reset}
        >
          Reset
        </button>
      </div>
      {model.inputs.length > 0 && (
        <div className="mb-scenario-cards">
          {worked.map(({ scenario, values }) => (
            <fieldset key={scenario.name} className="mb-scenario-card">
              <legend>{scenario.label}</legend>
              {model.inputs.map((input) => (
                <InputField
                  key={input.name}
                  input={input}
                  value={values.get(input.name) ?? null}
                  edited={edits.get(scenario.name)?.[input.name] !== undefined}
                  brand={brand}
                  onChange={(value) => {
                    set({
                      [`${prefix}${scenario.name}.${input.name}`]:
                        value.trim() === "" ? undefined : value,
                    });
                  }}
                />
              ))}
            </fieldset>
          ))}
        </div>
      )}
      <DataTable
        label="Modelled outputs"
        head={[
          "Output",
          ...worked.map(({ scenario }) => ({
            label: scenario.label,
            className: "mb-table-num",
          })),
        ]}
      >
        {model.outputs.map((output) => (
          <DataRow
            key={output.name}
            cells={[
              <details key="name" className="mb-scenario-formula">
                <summary>{output.label}</summary>
                <code>{output.formula}</code>
              </details>,
              ...worked.map(({ scenario, result }) => (
                <span key={scenario.name} data-output={output.name}>
                  {shown(
                    result.outputs.get(output.name) ?? null,
                    output.format,
                    brand,
                  )}
                </span>
              )),
            ]}
          />
        ))}
      </DataTable>
      {model.chart !== null && rows.length > 0 && (
        <ScenarioChart
          categories={rows.map((row) => String(row.by))}
          series={model.chart.lines.map((name) => ({
            name,
            values: rows.map((row) => row.values.get(name) ?? null),
          }))}
          scenarios={worked.map(({ scenario, result }) => ({
            name: `${scenario.label}: ${model.chart?.scenarioLine ?? ""}`,
            values: lineOf(result, model.chart?.scenarioLine ?? ""),
          }))}
          label={model.series.by}
        />
      )}
    </>
  );
}

const lineOf = (result: ScenarioResult, name: string) =>
  result.columns.get(name) ?? [];

/**
 * A what-if over governed numbers (docs/specs/2026-12-09-scenario-block.md):
 * each scenario's inputs, the outputs worked out for each, labelled as
 * modelled with each formula on demand, and an optional chart.
 */
export default function Scenario(props: BlockProps) {
  const read = useBlockRead();
  const query = scenarioDataQuery(props, read ?? undefined);
  const answer = useQuery(read === null ? { ...query, enabled: false } : query);
  const brand = useQuery(brandQuery);
  if (answer.error !== null) return <BlockFailure error={answer.error} />;
  if (brand.error !== null) return <BlockFailure error={brand.error} />;
  if (answer.data === undefined || brand.data === undefined)
    return <Loading what="the scenario" />;
  const { data } = answer;
  return (
    <section data-scenario className="mb-scenario">
      {data.overCap ? (
        <BlockEmpty>
          {`The page range holds ${String(data.totalRows)} rows by ${data.model.series.by}, more than this block's ${String(data.model.series.maxRows)}. A shorter range or a coarser by fits.`}
        </BlockEmpty>
      ) : (
        <Model
          data={data}
          brand={brand.data}
          prefix={scenarioKey(props.place)}
        />
      )}
    </section>
  );
}
