import { CsvLines } from "../block-csv";
import {
  allMetrics,
  buildingBlock,
  ReadingCatalog,
  metricLabel,
} from "../metric-list/data";
import { GlossaryTerms } from "../glossary";
import { MetricName } from "../../../catalog/metric/metric-name";
import { MetricLink } from "../../../catalog/metric/sheet-link";

const PARTS = [
  [
    "Kind",
    "Count, total, average, median, percentile, share, rate, ratio, snapshot or plan.",
  ],
  ["Subject", "The business thing counted or measured, in plain words."],
  [
    "Qualifier",
    "Deduction stage, then basis, then unit: after returns, at cost, per order, in hours.",
  ],
  [
    "VAT basis",
    "Every money metric says excl VAT or incl VAT, after all other qualifiers.",
  ],
  [
    "Currency",
    "Only named when the dataset holds more than one currency, after VAT. Otherwise read the format and description.",
  ],
] as const;

function nameParts(name: string): string[] {
  const vat = /_(excl|incl)_vat(?:_([a-z]+))?$/.exec(name);
  let subject = vat === null ? name : name.slice(0, vat.index);
  const prefix =
    /^(?:(?:plan_variance_of|plan|latest|opening)_)?(?:number_of|total|average|median|percentile_\d+|share_of)_/.exec(
      subject,
    );
  let kind = prefix?.[0].replace(/_$/, "") ?? "";
  if (prefix !== null) subject = subject.slice(prefix[0].length);
  else {
    const suffix = /_(rate|ratio)(?:_(.*))?$/.exec(subject);
    if (suffix !== null) {
      kind = suffix[1] ?? "";
      subject =
        subject.slice(0, suffix.index) +
        (suffix[2] === undefined ? "" : `_${suffix[2]}`);
    }
  }
  const qualifier = /_(?:after_|before_|at_|per_|in_)/.exec(subject);
  return [
    kind || "See the metric definition",
    qualifier === null ? subject : subject.slice(0, qualifier.index),
    qualifier === null ? "Not used" : subject.slice(qualifier.index + 1),
    vat === null ? "Not used" : `${vat[1] ?? ""}_vat`,
    vat?.[2] ?? "From format and description",
  ];
}
export default function Naming() {
  return (
    <ReadingCatalog>
      {(tree) => {
        const metrics = allMetrics(tree).filter(
          (metric) => !buildingBlock(metric),
        );
        const example =
          metrics.find((metric) =>
            /^total_.*_(excl|incl)_vat/.test(metric.name),
          ) ?? metrics[0];
        const values = example === undefined ? [] : nameParts(example.name);
        return (
          <div className="space-y-4">
            <CsvLines
              headings={["Part", "Rule", "Example"]}
              lines={PARTS.map(([label, explanation], index) => [
                label,
                explanation,
                values[index],
              ])}
            />
            <ol className="not-content grid gap-3 lg:grid-cols-5">
              {PARTS.map(([label, explanation], index) => (
                <li key={label} className="panel min-w-0 bg-surface">
                  <h3 data-name-part className="font-semibold">
                    {label}
                  </h3>
                  <p className="text-ink-secondary">{explanation}</p>
                  {example !== undefined && (
                    <p
                      data-name-value
                      className={
                        [
                          "Not used",
                          "From format and description",
                          "See the metric definition",
                        ].includes(values[index] ?? "")
                          ? "mt-2 text-ink-secondary"
                          : "mt-2 break-words font-mono text-meta"
                      }
                    >
                      {values[index]}
                    </p>
                  )}
                </li>
              ))}
            </ol>
            {example !== undefined && (
              <p>
                Worked example:{" "}
                <MetricLink
                  dataset={example.dataset}
                  metric={example.name}
                  className="link"
                >
                  <MetricName
                    tree={tree}
                    dataset={example.dataset}
                    metric={example.name}
                  >
                    {metricLabel(example)}
                  </MetricName>
                </MetricLink>{" "}
                <code className="mt-1 block break-all">{example.name}</code>
              </p>
            )}
            {tree.terms.some((term) => term.group === "name_patterns") ? (
              <GlossaryTerms tree={tree} group="name_patterns" />
            ) : (
              <p className="text-ink-muted">
                The glossary has no name-pattern terms yet.
              </p>
            )}
          </div>
        );
      }}
    </ReadingCatalog>
  );
}
