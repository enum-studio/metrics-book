import { type NumberBrand } from "@metrics-book/charts";
import { queryOptions } from "@tanstack/react-query";
import { configureTheme, type ThemeChoice, type ThemeModes } from "./theme";
import { failed } from "../api/client";
import { stylesAddress } from "./project-styles";

/** What the shell shows of the project's brand.json, which mb build bakes and the api serves at /brand/. */
export type Brand = NumberBrand & {
  modes: ThemeModes;
  default_mode: ThemeChoice;
  density: "compact" | "comfortable";
  /** Frosted glass on the floating layer, or solid as before (K10). */
  material: "solid" | "glass";
  components: {
    rail: {
      style: "light" | "dark";
      active: "tint" | "pill";
      items: "regular" | "large";
    };
    page: { inset: "normal" | "none" };
    kpi_tiles: {
      layout: "joined" | "cards";
      change: "pill" | "inline";
      label: "plain" | "dotted";
    };
    segmented: { style: "joined" | "pills" };
    nav_item: { style: "soft" | "filled" };
    tooltip: { style: "raised" | "inverse" };
    section_titles: {
      numbered: boolean;
      number_font: "numbers" | "display";
      number_style: "normal" | "italic";
      number_colour: "muted" | "previous";
    };
    strip: { style: "none" | "gradient" };
    charts: {
      line: "regular" | "bold";
      tooltip: "raised" | "inverse" | "dark";
    };
  };
  name: string;
  /** The line printed at the foot of an exported statement (brand.json `statement_footer`); empty for none. */
  statementFooter: string;
  /** True when the logo is the project's own, not the core's (brand.json `own_logo`). */
  ownLogo: boolean;
  /** The project drew a light logo (brand.json `own_logo_light`); a statement prints no logo it did not draw. */
  ownLogoLight: boolean;
  /** The project drew a dark logo (brand.json `own_logo_dark`). */
  ownLogoDark: boolean;
  /** The weekday a week starts on (brand.json `week_starts`). */
  weekStarts: string;
  paths: Readonly<Record<string, string>>;
  /** Where the project's own stylesheet for its pages is, when it has one (brand.json `styles`). */
  styles: string | undefined;
  /**
   * The values and pinned faces a custom block's frame gets (brand.json `kit`),
   * unread: the custom block holds it to look.ts's rule, so a refused kit fails
   * that block alone.
   */
  kit: unknown;
};

export const brandQuery = queryOptions({
  queryKey: ["brand"],
  staleTime: Infinity,
  queryFn: async (): Promise<Brand> => {
    const response = await fetch("/brand/brand.json");
    if (!response.ok) throw failed(response.status, null);
    const brand = parseBrand(await response.json());
    applyBrand(brand);
    return brand;
  },
});

export function parseBrand(document: unknown): Brand {
  if (typeof document !== "object" || document === null)
    throw new Error("brand.json is not an object");
  const name: unknown = Reflect.get(document, "name");
  const paths: unknown = Reflect.get(document, "paths");
  if (typeof name !== "string" || typeof paths !== "object" || paths === null)
    throw new Error("brand.json needs name and paths");
  const entries = Object.entries(paths).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  const locale: unknown = Reflect.get(document, "locale");
  const currency: unknown = Reflect.get(document, "currency");
  if (typeof locale !== "string" || typeof currency !== "string")
    throw new Error("brand.json needs locale and currency");
  const modes: unknown = Reflect.get(document, "modes");
  const defaultMode: unknown = Reflect.get(document, "default_mode");
  const density: unknown = Reflect.get(document, "density");
  if (!isModes(modes) || !isChoice(defaultMode) || !isDensity(density))
    throw new Error("brand.json has invalid modes or density");
  const components: unknown = Reflect.get(document, "components");
  /** A variant's value; `missing` is what a brand.json written before the variant existed draws. */
  const read = <T extends string>(
    group: string,
    key: string,
    options: readonly T[],
    missing?: T,
  ): T => {
    const entry: unknown =
      typeof components === "object" && components !== null
        ? Reflect.get(components, group)
        : undefined;
    const value: unknown =
      typeof entry === "object" && entry !== null
        ? Reflect.get(entry, key)
        : undefined;
    if (value === undefined && missing !== undefined) return missing;
    const option = options.find((candidate) => candidate === value);
    if (option === undefined)
      throw new Error(`brand.json has invalid ${group}`);
    return option;
  };
  const section: unknown =
    typeof components === "object" && components !== null
      ? Reflect.get(components, "section_titles")
      : undefined;
  const numbered: unknown =
    typeof section === "object" && section !== null
      ? Reflect.get(section, "numbered")
      : undefined;
  if (typeof numbered !== "boolean")
    throw new Error("brand.json has invalid section_titles");
  const weekStarts: unknown = Reflect.get(document, "week_starts");
  if (typeof weekStarts !== "string")
    throw new Error("brand.json needs week_starts");
  const footer: unknown = Reflect.get(document, "statement_footer");
  return {
    name,
    statementFooter: typeof footer === "string" ? footer : "",
    ownLogo: Reflect.get(document, "own_logo") === true,
    ownLogoLight: Reflect.get(document, "own_logo_light") === true,
    ownLogoDark: Reflect.get(document, "own_logo_dark") === true,
    locale,
    currency,
    weekStarts,
    paths: Object.fromEntries(entries),
    styles: stylesAddress(document),
    kit: Reflect.get(document, "kit"),
    modes,
    default_mode: defaultMode,
    density,
    material: readMaterial(Reflect.get(document, "material")),
    components: {
      rail: {
        style: read("rail", "style", ["light", "dark"]),
        active: read("rail", "active", ["tint", "pill"], "tint"),
        items: read("rail", "items", ["regular", "large"], "regular"),
      },
      page: { inset: read("page", "inset", ["normal", "none"]) },
      kpi_tiles: {
        layout: read("kpi_tiles", "layout", ["joined", "cards"]),
        change: read("kpi_tiles", "change", ["pill", "inline"], "pill"),
        label: read("kpi_tiles", "label", ["plain", "dotted"], "plain"),
      },
      segmented: { style: read("segmented", "style", ["joined", "pills"]) },
      nav_item: {
        style: read("nav_item", "style", ["soft", "filled"], "soft"),
      },
      tooltip: {
        style: read("tooltip", "style", ["raised", "inverse"], "raised"),
      },
      section_titles: {
        numbered,
        number_font: read(
          "section_titles",
          "number_font",
          ["numbers", "display"],
          "numbers",
        ),
        number_style: read(
          "section_titles",
          "number_style",
          ["normal", "italic"],
          "normal",
        ),
        number_colour: read(
          "section_titles",
          "number_colour",
          ["muted", "previous"],
          "muted",
        ),
      },
      strip: { style: read("strip", "style", ["none", "gradient"], "none") },
      charts: {
        line: read("charts", "line", ["regular", "bold"], "regular"),
        tooltip: read(
          "charts",
          "tooltip",
          ["raised", "inverse", "dark"],
          "raised",
        ),
      },
    },
  };
}

function isModes(value: unknown): value is Brand["modes"] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 2 &&
    value.every((mode) => mode === "light" || mode === "dark") &&
    new Set(value).size === value.length
  );
}

function isChoice(value: unknown): value is ThemeChoice {
  return value === "light" || value === "dark" || value === "system";
}

/** The look's material; a brand.json from before it draws solid. */
function readMaterial(value: unknown): Brand["material"] {
  if (value === undefined) return "solid";
  if (value === "solid" || value === "glass") return value;
  throw new Error("brand.json has invalid material");
}

function isDensity(value: unknown): value is Brand["density"] {
  return value === "compact" || value === "comfortable";
}

/** The file for a role in the shown theme: its dark variant when the brand has one. */
export function brandFile(
  brand: Brand,
  role: "logo" | "mark",
  dark: boolean,
): string | undefined {
  return (dark ? brand.paths[`${role}_dark`] : undefined) ?? brand.paths[role];
}

export function applyBrand(brand: Brand): void {
  const root = document.documentElement;
  const { components } = brand;
  root.setAttribute("data-corners", "round");
  root.setAttribute("data-density", brand.density);
  root.setAttribute("data-material", brand.material);
  root.setAttribute("data-rail", components.rail.style);
  root.setAttribute("data-rail-items", components.rail.items);
  root.setAttribute("data-strip", components.strip.style);
  root.setAttribute("data-kpi-change-style", components.kpi_tiles.change);
  root.setAttribute("data-kpi-label-style", components.kpi_tiles.label);
  root.setAttribute(
    "data-section-number-font",
    components.section_titles.number_font,
  );
  root.setAttribute(
    "data-section-number-style",
    components.section_titles.number_style,
  );
  root.setAttribute(
    "data-section-number-colour",
    components.section_titles.number_colour,
  );
  root.setAttribute("data-chart-line", components.charts.line);
  root.setAttribute("data-chart-tooltip", components.charts.tooltip);
  root.setAttribute("data-page-inset", components.page.inset);
  root.setAttribute("data-kpi-layout", components.kpi_tiles.layout);
  root.setAttribute("data-segmented", components.segmented.style);
  // The brand's rail.active pill is the look's filled rail item, one rule set.
  root.setAttribute(
    "data-nav-item",
    components.rail.active === "pill" ? "filled" : components.nav_item.style,
  );
  root.setAttribute("data-tooltip", components.tooltip.style);
  root.setAttribute(
    "data-section-numbers",
    String(components.section_titles.numbered),
  );
  configureTheme(brand.modes, brand.default_mode);
}

const FONT_WAIT_MS = 10_000;
const IMAGE_MOST_BYTES = 512 * 1024;
const IMAGE_TYPE = /^image\/(?:svg\+xml|png|jpeg|webp)(?=;|$)/u;

/** A logo or mark of the brand as a `data:` address, for a frame that loads nothing. */
export async function brandImage(path: string): Promise<string> {
  const response = await fetch(path, {
    redirect: "error",
    signal: AbortSignal.timeout(FONT_WAIT_MS),
  });
  const type = IMAGE_TYPE.exec(response.headers.get("content-type") ?? "")?.[0];
  if (!response.ok || type === undefined)
    throw new Error(`${path} is not served as an image`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > IMAGE_MOST_BYTES)
    throw new Error(`${path} is too large for a frame`);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return `data:${type};base64,${btoa(text)}`;
}

/** A project's own font file under /brand/fonts/, or a refusal when the answer is anything but that type of font. */
export async function brandFont(path: string, type: string): Promise<Blob> {
  const response = await fetch(path, {
    redirect: "error",
    signal: AbortSignal.timeout(FONT_WAIT_MS),
  });
  if (!response.ok || response.headers.get("content-type") !== type)
    throw new Error(`${path} is not served as ${type}`);
  return response.blob();
}
