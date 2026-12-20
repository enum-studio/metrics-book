import type { DatasetAnswer, ModelField } from "./catalog-shapes.js";

/**
 * A dataset as an agent first reads it: enough to choose a metric, a field and
 * a join, with each field once. datasetAnswer lists every field twice, under
 * its model and in `dimensions`, with ids and empty lists, and most of its
 * weight is text of fields the agent never picks.
 *
 * Both functions only leave things out of an answer getDataset already decided,
 * redacted and audited for this caller. They read nothing else.
 */
export function datasetOutline(answer: DatasetAnswer) {
  const texts = dimensionsByField(answer);
  return {
    ...filled({
      id: answer.id,
      name: answer.name,
      label: answer.label,
      description: answer.description,
      tags: answer.tags,
      labels: answer.labels,
    }),
    from_template: answer.from_template,
    metrics: answer.metrics.map((metric) =>
      filled({
        name: metric.name,
        summary: metric.summary,
        not_the_same_as: metric.not_the_same_as,
        aliases: metric.aliases,
        ...origin(metric, answer),
      }),
    ),
    models: answer.models.map((model) => ({
      ...filled({
        name: model.name,
        label: model.label,
        summary: model.summary,
        aliases: model.aliases,
        measure_policy_tags: model.measure_policy_tags,
        measure_policy_tags_unfit: model.measure_policy_tags_unfit,
        ...origin(model, answer),
      }),
      fields: model.fields.map(({ value_descriptions, ...field }) => {
        const text = texts.get(`${model.name}.${field.name}`);
        return filled({
          ...field,
          label: spelledAs(field.label, field.name) ? null : field.label,
          hidden: null,
          primary_key: field.primary_key || null,
          summary: text?.summary,
          aliases: text?.aliases,
          // What each value means is read by name, like any longer text.
          more:
            text?.details === undefined && value_descriptions === undefined
              ? null
              : true,
          ...(text && origin(text, model)),
        });
      }),
    })),
    relationships: answer.relationships,
    // Every mart is served from one published run, so it is said once.
    ...(answer.marts[0] && { freshness: answer.marts[0].freshness }),
    ...(answer.data_freshness && { data_freshness: answer.data_freshness }),
    truncated: answer.truncated,
    catalog: answer.catalog,
  };
}

/**
 * The whole text of the fields an agent picked, by `model.field`. A name this
 * caller may not see and one that does not exist are the same `not_found`.
 */
export function datasetFields(answer: DatasetAnswer, picked: string[]) {
  const texts = dimensionsByField(answer);
  const known = new Map<string, ModelField>(
    answer.models.flatMap((model) =>
      model.fields.map(
        (field) => [`${model.name}.${field.name}`, field] as const,
      ),
    ),
  );
  const names = [
    ...new Set(picked.map((name) => name.replace(/^dimension:/u, ""))),
  ];
  return {
    id: answer.id,
    name: answer.name,
    fields: names.flatMap((name) => {
      const field = known.get(name);
      return field ? [{ ...texts.get(name), ...field, name }] : [];
    }),
    not_found: names.filter((name) => !known.has(name)),
    truncated: answer.truncated,
    catalog: answer.catalog,
  };
}

/** A dimension's id is its model's, with the field's name after it. */
function dimensionsByField(answer: DatasetAnswer) {
  const byId = new Map(answer.dimensions.map((each) => [each.id, each]));
  return new Map<string, DatasetAnswer["dimensions"][number]>(
    answer.models.flatMap((model) =>
      model.fields.flatMap((field) => {
        const found = byId.get(
          `${model.id.replace(/model:/u, "dimension:")}.${field.name}`,
        );
        return found ? [[`${model.name}.${field.name}`, found] as const] : [];
      }),
    ),
  );
}

/** Whether a label only repeats the name, as "Product category" does. */
const spelledAs = (label: string | null, name: string) =>
  label?.toLowerCase().replace(/[\s-]+/gu, "_") === name.toLowerCase();

/** Says where an item came from only when what holds it does not. */
const origin = (
  item: { from_template: boolean },
  holder: { from_template: boolean },
) =>
  item.from_template === holder.from_template
    ? {}
    : { from_template: item.from_template };

/** The entries that say something: no null, empty text or empty list. */
const filled = <T extends Record<string, unknown>>(item: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(item).filter(
      ([, value]) =>
        value !== undefined &&
        value !== null &&
        value !== "" &&
        !(Array.isArray(value) && value.length === 0),
    ),
  ) as Partial<T>;
