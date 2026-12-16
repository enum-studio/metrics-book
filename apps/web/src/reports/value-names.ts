import { valueNamerSource, type ValueNames } from "@metrics-book/charts";
import type { Plugin } from "./host";

/**
 * Gives a frame's script `mb.valueName(value, field)`, the name every page
 * shows for a stored value, so a data app reads as the page beside it does. It
 * changes no query and no filter: those take the stored value. Register it
 * last, since the plugins before it set `mb` as a whole.
 */
export function valueNamesPlugin(names: ValueNames): Plugin {
  return {
    name: "value-names",
    version: "1.0.0",
    frame: {
      setup: `var __anfraPlugin = { default(context) {
        const nameOf = ${valueNamerSource(names)};
        const valueName = (value, field) => typeof value === "string" || typeof value === "boolean" ? nameOf(String(value), String(field ?? "")) : value;
        context.window.mb = Object.freeze({ ...context.window.mb, valueName });
      }};`,
    },
  };
}
