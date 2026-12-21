import { useNameOf } from "../../pages/value-names";
import type { Model } from "./queries";

/** What each stored value of a field means, where the project described them. */
export function ValueMeanings({
  model,
  field,
}: {
  model: Model;
  field: Model["fields"][number];
}) {
  const nameOf = useNameOf();
  const described = Object.entries(field.value_descriptions ?? {});
  if (described.length === 0) return null;
  return (
    <dl className="field-values" aria-label={`Values of ${field.name}`}>
      {described.map(([value, text]) => (
        <div key={value}>
          <dt className="font-medium">
            {nameOf(value, `${model.name}.${field.name}`)}
          </dt>
          <dd>{text}</dd>
        </div>
      ))}
    </dl>
  );
}
