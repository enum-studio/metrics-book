import type { Brand } from "./brand";

/** The look fields mb build always writes into brand.json, at their defaults. */
export const DEFAULT_LOOK = {
  modes: ["light", "dark"],
  default_mode: "system",
  week_starts: "monday",
  density: "comfortable",
  material: "solid",
  components: {
    rail: { style: "light", active: "tint", items: "regular" },
    page: { inset: "normal" },
    kpi_tiles: { layout: "joined", change: "pill", label: "plain" },
    segmented: { style: "joined" },
    nav_item: { style: "soft" },
    tooltip: { style: "raised" },
    section_titles: {
      numbered: false,
      number_font: "numbers",
      number_style: "normal",
      number_colour: "muted",
    },
    strip: { style: "none" },
    charts: { line: "regular", tooltip: "raised" },
  },
} satisfies Pick<
  Brand,
  "modes" | "default_mode" | "density" | "material" | "components"
> & {
  week_starts: string;
};
