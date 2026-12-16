/**
 * The map's colours, made from the brand's palette. Land, roads and labels are
 * mixes of the palette's neutrals. Water, parks, sand and highways take the hue
 * the brand itself has for blue, green, yellow and slate, at lightnesses the
 * map fixes, so any palette gives a map that reads as a map and sits behind
 * the data.
 */

type Rgb = [number, number, number];

const toRgb = (colour: string): Rgb => {
  const hex = colour.trim().replace("#", "");
  const full = hex.length === 3 ? hex.replace(/./gu, "$&$&") : hex;
  return [0, 2, 4].map((at) =>
    Number.parseInt(full.slice(at, at + 2), 16),
  ) as Rgb;
};
const hex = (parts: readonly number[]) =>
  `#${parts
    .map((part) =>
      Math.round(Math.min(255, Math.max(0, part)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

/** The ends of every scale of lightness, whatever the brand. */
export const BLACK = hex([0, 0, 0]);
export const WHITE = hex([255, 255, 255]);

/** `a` moved towards `b`: 0 is `a`, 1 is `b`. */
export function mix(a: string, b: string, share: number): string {
  const to = toRgb(b);
  return hex(
    toRgb(a).map((part, index) => part + ((to[index] ?? 0) - part) * share),
  );
}

/** A colour at another opacity, for the heat layer's fade. */
export const faded = (colour: string, opacity: number) =>
  `${hex(toRgb(colour))}${hex([opacity * 255]).slice(1)}`;

/** Hue in degrees, with saturation and lightness from 0 to 1. */
export function toHsl(colour: string): [number, number, number] {
  const [r, g, b] = toRgb(colour).map((part) => part / 255) as Rgb;
  const high = Math.max(r, g, b);
  const low = Math.min(r, g, b);
  const light = (high + low) / 2;
  const span = high - low;
  if (span === 0) return [0, 0, light];
  const turn =
    high === r
      ? ((g - b) / span + 6) % 6
      : high === g
        ? (b - r) / span + 2
        : (r - g) / span + 4;
  return [turn * 60, span / (1 - Math.abs(2 * light - 1)), light];
}

function fromHsl(hue: number, saturation: number, light: number): string {
  const reach = saturation * Math.min(light, 1 - light);
  const part = (offset: number) => {
    const at = (offset + hue / 30) % 12;
    return 255 * (light - reach * Math.max(-1, Math.min(at - 3, 9 - at, 1)));
  };
  return hex([part(0), part(8), part(4)]);
}

/** The palette roles the map is made from, read from the page. */
export type CityRoles = {
  page: string;
  surface: string;
  raised: string;
  sunken: string;
  ink: string;
  inkSecondary: string;
  inkMuted: string;
  border: string;
  accent: string;
  accentInk: string;
  better: string;
  warning: string;
  /** cat-1 to cat-8. */
  categorical: readonly string[];
  /** seq-1 to seq-7, as the shown theme orders them. */
  sequential: readonly string[];
  dark: boolean;
  /** The brand's text font, as a CSS font family list. */
  font: string;
};

/** Which of the brand's colours is nearest a hue, or the hue itself when none is close. */
function brandHue(
  roles: CityRoles,
  wanted: number,
  reach: number,
  candidates: readonly string[] = [
    ...roles.sequential,
    ...roles.categorical,
    roles.accent,
    roles.better,
    roles.warning,
  ],
): number {
  let found = wanted;
  let nearest = reach;
  for (const colour of candidates) {
    const [hue, saturation] = toHsl(colour);
    if (saturation < 0.15) continue;
    const apart = Math.abs(((hue - wanted + 540) % 360) - 180);
    if (apart < nearest) {
      nearest = apart;
      found = hue;
    }
  }
  return found;
}

export type CityColours = ReturnType<typeof cityColours>;

/**
 * The heat's steps, from the first warmth to the busiest land. Their hues are
 * fixed, not the brand's: heat reads as yellow, orange and red, and a brand's
 * own blue would be lost on the water. The yellow leans to amber, because the
 * water shines through it and turns a pure one green, and the red leans to
 * wine, which sits beside the blue of the water and the highways.
 */
const heat = (dark: boolean) =>
  dark
    ? ([
        fromHsl(38, 0.62, 0.5),
        fromHsl(38, 0.86, 0.6),
        fromHsl(23, 0.86, 0.57),
        fromHsl(6, 0.78, 0.55),
        fromHsl(350, 0.78, 0.52),
      ] as const)
    : ([
        fromHsl(40, 0.95, 0.74),
        fromHsl(43, 0.95, 0.62),
        fromHsl(26, 0.9, 0.58),
        fromHsl(8, 0.72, 0.5),
        fromHsl(350, 0.66, 0.38),
      ] as const);

export function cityColours(roles: CityRoles) {
  const water = brandHue(roles, 192, 30);
  const green = brandHue(roles, 145, 35);
  const yellow = brandHue(roles, 40, 20);
  const slate = brandHue(roles, 208, 25);
  if (roles.dark) {
    const ground = roles.page;
    const land = mix(ground, roles.ink, 0.1);
    const road = mix(land, fromHsl(slate, 0.3, 0.6), 0.32);
    return {
      land,
      water: mix(ground, BLACK, 0.42),
      park: mix(land, fromHsl(green, 0.5, 0.42), 0.3),
      sand: mix(land, fromHsl(yellow, 0.5, 0.55), 0.08),
      built: mix(land, roles.ink, 0.03),
      building: roles.ink,
      road,
      casing: mix(land, BLACK, 0.18),
      highway: mix(land, fromHsl(slate, 0.42, 0.62), 0.62),
      highwayCasing: mix(land, BLACK, 0.3),
      rail: mix(land, roles.ink, 0.22),
      border: mix(land, roles.ink, 0.36),
      label: mix(roles.inkSecondary, land, 0.12),
      strong: roles.ink,
      halo: mix(ground, BLACK, 0.25),
      waterLabel: fromHsl(water, 0.35, 0.58),
      parkLabel: fromHsl(green, 0.34, 0.66),
      shield: mix(land, fromHsl(slate, 0.42, 0.62), 0.4),
      shieldInk: roles.ink,
      transit: fromHsl(slate, 0.35, 0.56),
      place: mix(roles.inkMuted, land, 0.2),
      heat: heat(true),
    };
  }
  const land = mix(roles.surface, roles.sunken, 0.72);
  return {
    land,
    water: fromHsl(water, 0.56, 0.78),
    park: fromHsl(green, 0.42, 0.85),
    sand: mix(land, fromHsl(yellow, 0.8, 0.72), 0.27),
    built: mix(land, roles.ink, 0.025),
    building: roles.ink,
    road: mix(fromHsl(slate, 0.2, 0.85), land, 0.12),
    casing: mix(fromHsl(slate, 0.2, 0.74), land, 0.2),
    highway: fromHsl(slate, 0.3, 0.68),
    highwayCasing: fromHsl(slate, 0.3, 0.55),
    rail: mix(land, roles.ink, 0.2),
    border: mix(land, roles.ink, 0.4),
    label: roles.inkSecondary,
    strong: roles.ink,
    halo: WHITE,
    waterLabel: fromHsl(water, 0.5, 0.34),
    parkLabel: fromHsl(green, 0.45, 0.3),
    shield: fromHsl(slate, 0.5, 0.42),
    shieldInk: WHITE,
    transit: fromHsl(slate, 0.3, 0.42),
    place: roles.inkMuted,
    heat: heat(false),
  };
}

/** The palette as the page shows it now, from /brand/palette.css's custom properties. */
export function readCityRoles(
  dark: boolean,
  root: Element = document.documentElement,
): CityRoles {
  const style = getComputedStyle(root);
  const read = (name: string) => style.getPropertyValue(`--${name}`).trim();
  const series = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) =>
      read(`mb-${name}-${String(index + 1)}`),
    ).filter((colour) => /^#[0-9a-f]{3,6}$/iu.test(colour));
  const role = (name: string, otherwise: string) => {
    const colour = read(`mb-${name}`);
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu.test(colour) ? colour : otherwise;
  };
  const surface = role("surface", dark ? BLACK : WHITE);
  const ink = role("ink", dark ? WHITE : BLACK);
  const accent = role("accent", role("current", ink));
  return {
    page: role("page", surface),
    surface,
    raised: role("surface-raised", surface),
    sunken: role("sunken", mix(surface, ink, 0.05)),
    ink,
    inkSecondary: role("ink-secondary", mix(ink, surface, 0.25)),
    inkMuted: role("ink-muted", mix(ink, surface, 0.4)),
    border: role("border", mix(surface, ink, 0.12)),
    accent,
    accentInk: role("accent-ink", surface),
    better: role("better", accent),
    warning: role("warning", accent),
    categorical: series("cat", 8),
    sequential: series("seq", 7),
    dark,
    font: read("font-text") || "sans-serif",
  };
}
