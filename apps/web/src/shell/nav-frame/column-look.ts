/*
 * The kit's tokens hold the page's colours, and a sidebar may have its own
 * (palette.css): a project's drawing takes those of the column it stands in.
 */
import type { FrameLook } from "../../pages/blocks/custom/look";

type Colours = Readonly<Record<string, string>>;

const ROLES = [
  "page surface surface-raised sunken ink ink-secondary ink-muted border",
  "input accent accent-ink accent-soft nav-highlight badge badge-ink",
  "better worse warning",
].flatMap((roles) => roles.split(" ").map((role) => `--mb-${role}`));
// As mb build writes one, and nothing else reaches the frame's stylesheet.
const COLOUR = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;

/** The roles a sidebar draws with, as `read` finds them on the column. */
export function coloursOf(read: (name: string) => string): Colours {
  return Object.fromEntries(
    ROLES.flatMap((name) => {
      const value = read(name).trim();
      return COLOUR.test(value) ? [[name, value]] : [];
    }),
  );
}

/**
 * The look with the column's colours in this scheme. The look itself where they
 * are the page's, so a change of theme makes no frame anew there.
 */
export function lookIn(
  look: FrameLook,
  scheme: "light" | "dark",
  colours: Colours,
): FrameLook {
  const page = look.tokens[scheme] ?? {};
  if (Object.entries(colours).every(([name, value]) => page[name] === value))
    return look;
  return {
    ...look,
    tokens: { ...look.tokens, [scheme]: { ...page, ...colours } },
  };
}
