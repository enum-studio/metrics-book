import { Explained } from "../../shell/explained";
import { sentence } from "../../shell/text";
import type { Dataset, Model } from "./queries";
import { shortText } from "../short-text";

/** A field's name, with its description where the dataset has one for it. */
export function FieldName({
  dataset,
  model,
  field,
}: {
  dataset: Dataset;
  model: Model;
  field: Model["fields"][number];
}) {
  const name = field.label ?? sentence(field.name);
  const text = dataset.dimensions
    .find((each) => each.id === `dimension:${model.name}.${field.name}`)
    ?.summary.trim();
  return (
    <span className="font-medium">
      <Explained
        alone
        meaning={text ? { name, text: shortText(text) } : undefined}
      >
        {name}
      </Explained>
    </span>
  );
}
