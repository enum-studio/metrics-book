import { Link, getRouteApi } from "@tanstack/react-router";
import { DataGroup, DataRow, DataTable } from "../../shell/data-table";
import { TechnicalName } from "../../shell/page";
import { PolicyTags } from "../../shell/policy-tags";
import { fieldType, readable, sentence } from "../../shell/text";
import { words } from "../formula/formula";
import { FieldName } from "./field-name";
import { ValueMeanings } from "./value-meanings";
import type { Dataset, Model } from "./queries";
import { DATASET_TABS, type DatasetTab } from "../../url-state";
import { ShortText } from "../short-text";

const TAB_TEXT: Record<DatasetTab, string> = {
  overview: "Overview",
  fields: "Fields",
  access: "Access",
  quality: "Quality",
};

const route = getRouteApi("/shell/tree/catalog/datasets/$name");

/** The open tab, from the route's `tab` search param; absent means overview. */
export function useDatasetTab(): DatasetTab {
  const tab = route.useSearch().tab;
  return DATASET_TABS.find((each) => each === tab) ?? "overview";
}

export function DatasetTabs({ name, tab }: { name: string; tab: DatasetTab }) {
  return (
    <nav aria-label="Dataset tabs" className="tabs">
      {DATASET_TABS.map((id) => (
        <Link
          key={id}
          to="/catalog/datasets/$name"
          params={{ name }}
          search={(previous) => ({
            ...previous,
            tab: id === "overview" ? undefined : id,
          })}
          resetScroll={false}
          activeOptions={{ explicitUndefined: true }}
          aria-current={tab === id ? "page" : undefined}
          className="tab"
        >
          {TAB_TEXT[id]}
        </Link>
      ))}
    </nav>
  );
}

const modelLabel = (model: Model) => model.label ?? readable(model.name);

/** What the viewer gets for a field: its tags decide, never its values. */
function forYou(field: Model["fields"][number]): string {
  if ((field.policy_tags_lineage_untagged?.length ?? 0) > 0) return "Locked";
  if (field.masked === true) return "Masked";
  return (field.policy_tags?.length ?? 0) > 0 ? "Shown as is" : "Untagged";
}

const FIELDS_HEAD = ["Field", "Type", "Policy tags", "For you"];

export function FieldsTab({
  dataset,
  labels,
}: {
  dataset: Dataset;
  /** The tree's metric labels by name, as the overview shows them. */
  labels: ReadonlyMap<string, string | null>;
}) {
  const tagged = dataset.models.flatMap((model) =>
    Object.entries(model.measure_policy_tags ?? {})
      .filter(([, tags]) => tags.length > 0)
      .map(([measure, tags]) => ({ model, measure, tags })),
  );
  const filled = dataset.models.filter((model) => model.fields.length > 0);
  return (
    <div className="space-y-7">
      <section>
        <h2 className="section-title mb-2">Dimensions</h2>
        {filled.length === 0 ? (
          <p className="text-ink-muted">This dataset has no fields.</p>
        ) : (
          <DataTable label="Dimensions" head={FIELDS_HEAD} grouped>
            {filled.map((model) => (
              <DataGroup key={model.id} label={modelLabel(model)}>
                {model.fields.map((field) => (
                  <DataRow
                    key={field.name}
                    cells={[
                      <span key="field">
                        <FieldName
                          dataset={dataset}
                          model={model}
                          field={field}
                        />
                        <span className="field-notes">
                          <TechnicalName value={field.name} />
                          {field.primary_key && <span>Primary key</span>}
                          {field.hidden && <span>Hidden</span>}
                        </span>
                        <ValueMeanings model={model} field={field} />
                      </span>,
                      fieldType(field.type ?? "unknown"),
                      <PolicyTags
                        key="tags"
                        tags={field.policy_tags}
                        fallback={field.policy_tags_fallback}
                        unfit={field.policy_tags_unfit}
                        lineage={field.policy_tags_lineage_untagged}
                        compact
                      />,
                      forYou(field),
                    ]}
                  />
                ))}
              </DataGroup>
            ))}
          </DataTable>
        )}
      </section>
      <section>
        <h2 className="section-title mb-2">Metrics</h2>
        {dataset.metrics.length === 0 ? (
          <p className="text-ink-muted">This dataset has no metrics.</p>
        ) : (
          <ul className="divide-y divide-border">
            {dataset.metrics.map((metric) => (
              <li
                key={metric.id}
                className="grid gap-x-6 gap-y-0.5 py-2 md:grid-cols-[18rem_minmax(0,1fr)]"
              >
                <Link
                  to="/catalog/metrics/$dataset/$metric"
                  params={{ dataset: dataset.name, metric: metric.name }}
                  className="metric-link row-link min-w-0 break-words"
                >
                  {labels.get(metric.name) ?? sentence(words(metric.name))}
                </Link>
                <p className="max-w-(--measure) text-ink-secondary">
                  <ShortText text={metric.summary} />
                </p>
              </li>
            ))}
          </ul>
        )}
        {tagged.length > 0 && (
          <div className="mt-5">
            <h3 className="mb-2 font-medium">Measures with policy tags</h3>
            <DataTable
              label="Measures with policy tags"
              head={["Measure", "Policy tags"]}
            >
              {tagged.map(({ model, measure, tags }) => (
                <DataRow
                  key={`${model.name}.${measure}`}
                  cells={[
                    <span key="measure">
                      <span className="font-medium">
                        {sentence(words(measure))}
                      </span>
                      <span className="field-notes">
                        <TechnicalName value={`${model.name}.${measure}`} />
                      </span>
                    </span>,
                    <PolicyTags key="tags" tags={tags} compact />,
                  ]}
                />
              ))}
            </DataTable>
          </div>
        )}
      </section>
    </div>
  );
}

export function AccessTab({ dataset }: { dataset: Dataset }) {
  const domains = dataset.tags.filter((tag) => tag.startsWith("domain:"));
  const covered = dataset.models.flatMap((model) =>
    model.fields
      .filter(
        (field) =>
          field.masked === true ||
          (field.policy_tags_lineage_untagged?.length ?? 0) > 0,
      )
      .map((field) => ({ model, field })),
  );
  return (
    <div className="space-y-7">
      <dl className="facts">
        <div>
          <dt>Your access</dt>
          <dd>You can read this dataset.</dd>
        </div>
        <div>
          <dt>Domain</dt>
          <dd>
            {domains.length === 0
              ? "No domain tag"
              : domains.map((tag) => (
                  <code key={tag} className="mr-2">
                    {tag}
                  </code>
                ))}
          </dd>
        </div>
      </dl>
      <section>
        <h2 className="section-title mb-2">Fields masked for you</h2>
        {covered.length === 0 ? (
          <p className="text-ink-muted">
            No field of this dataset is masked for you.
          </p>
        ) : (
          <DataTable
            label="Fields masked for you"
            head={["Field", "Table", "Policy tags", "What you get"]}
          >
            {covered.map(({ model, field }) => (
              <DataRow
                key={`${model.name}.${field.name}`}
                cells={[
                  <span key="field">
                    <FieldName dataset={dataset} model={model} field={field} />
                    <span className="field-notes">
                      <TechnicalName value={field.name} />
                    </span>
                  </span>,
                  modelLabel(model),
                  <PolicyTags
                    key="tags"
                    tags={field.policy_tags}
                    fallback={field.policy_tags_fallback}
                    unfit={field.policy_tags_unfit}
                    lineage={field.policy_tags_lineage_untagged}
                    compact
                  />,
                  forYou(field),
                ]}
              />
            ))}
          </DataTable>
        )}
      </section>
      <p className="max-w-(--measure) text-ink-muted">
        Access is decided on every request and each read is recorded. Your
        admins manage who can see what.
      </p>
    </div>
  );
}
