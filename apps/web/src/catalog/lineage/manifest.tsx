import { calendarDate } from "../../shell/dates";
import { sentence } from "../../shell/text";
import type { LineageNode } from "./graph";

/** What the dbt manifest declares for a model; each fact is left out when the model does not declare it. */
export function ModelManifest({
  manifest,
  materialization,
}: {
  manifest: LineageNode["manifest"];
  materialization?: string | null;
}) {
  if (!manifest && !materialization) return null;
  const facts: [string, string][] = [];
  if (materialization) facts.push(["Stored as", sentence(materialization)]);
  if (manifest?.access) facts.push(["Access", sentence(manifest.access)]);
  if (manifest)
    facts.push([
      "Contract enforced",
      manifest.contract_enforced ? "Yes" : "No",
    ]);
  if (manifest?.version) facts.push(["Version", manifest.version]);
  if (manifest?.deprecation_date)
    facts.push(["Deprecation date", calendarDate(manifest.deprecation_date)]);
  const key = manifest?.primary_key ?? [];
  return (
    <dl aria-label="Model manifest" className="facts mt-2">
      {facts.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
      {key.length > 0 && (
        <div>
          <dt>Primary key</dt>
          <dd>
            {key.map((column, index) => (
              <span key={column}>
                {index > 0 && ", "}
                <code>{column}</code>
              </span>
            ))}
          </dd>
        </div>
      )}
    </dl>
  );
}
