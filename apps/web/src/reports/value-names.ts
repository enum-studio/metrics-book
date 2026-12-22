import {
  valueNamerSource,
  valueSettingsSource,
  type ValueNames,
} from "@metrics-book/charts";
import type { Plugin } from "./host";

/**
 * Gives a frame's script `mb.valueName(value, field)`, the name every page
 * shows for a stored value, so a data app reads as the page beside it does.
 * `mb.valueOrder(field)` is the project's order of the field's stored values and
 * `mb.valueTone(value, field)` says bad, watch or fine where a value is a state,
 * so a script holds neither list itself. They change no query and no filter:
 * those take the stored value. Register it last, since the plugins before it set
 * `mb` as a whole.
 */
export function valueNamesPlugin(names: ValueNames): Plugin {
  return {
    name: "value-names",
    version: "1.0.0",
    frame: {
      setup: `var __anfraPlugin = { default(context) {
        const nameOf = ${valueNamerSource(names)};
        const valueName = (value, field) => typeof value === "string" || typeof value === "boolean" ? nameOf(String(value), String(field ?? "")) : value;
        const about = ${valueSettingsSource(names)};
        const of = (field) => Object.hasOwn(about, String(field)) ? about[String(field)] : {};
        const valueOrder = (field) => [...(of(field).order ?? [])];
        const valueTone = (value, field) => { const { tones = {} } = of(field); return Object.hasOwn(tones, String(value)) ? tones[String(value)] : undefined; };
        context.window.mb = Object.freeze({ ...context.window.mb, valueName, valueOrder, valueTone });
      }};`,
    },
  };
}
