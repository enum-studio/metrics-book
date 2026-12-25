import { z } from "zod";
import type { CatalogAction } from "../access/page-catalog.js";

type Field = CatalogAction["fields"][number];

/**
 * What one field takes. The action's own checks come after it, and say more. `source` is the
 * tool that gives the choices back, where the assistant has it: one it has not is not named.
 */
export function fieldSchema(field: Field, source?: string): z.ZodType {
  const {
    type,
    min,
    max,
    scale,
    options,
    unit,
    of,
    options_from: from,
  } = field;
  const told = [
    ...(typeof unit === "string" ? [`In ${unit}.`] : []),
    ...(scale !== undefined
      ? [`At most ${String(scale)} digits after the point.`]
      : []),
    ...(type === "person" ? ["The email address of a person here."] : []),
    ...(of !== undefined ? [`The key of a row, in ${of}.`] : []),
    ...(from !== undefined
      ? [
          source === undefined
            ? "One of a list of values, checked when it is used."
            : `One of the values ${source} gives back.`,
        ]
      : []),
  ].join(" ");
  // What a read gives back is known at the press alone, and is held to it there.
  const choice = () =>
    options === undefined ? z.string().min(1) : z.enum(options);
  const schema = () => {
    switch (type) {
      case "number": {
        const above = min === undefined ? z.number() : z.number().min(min);
        return max === undefined ? above : above.max(max);
      }
      case "bool":
        return z.boolean();
      case "date":
        return z.iso.date();
      case "choice":
        return choice();
      case "list": {
        const least = z.array(choice()).min(min ?? (field.required ? 1 : 0));
        return max === undefined ? least : least.max(max);
      }
      default:
        return max === undefined ? z.string() : z.string().max(max);
    }
  };
  const described = told === "" ? schema() : schema().describe(told);
  // One with `within` is required whatever the file says (action-limits.ts).
  return field.required === true || field.within !== undefined
    ? described
    : described.optional();
}
