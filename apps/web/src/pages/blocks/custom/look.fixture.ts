import kit from "./look.fixture.json";
import { parseLook } from "./look";

/**
 * brand.json's `kit` as mb build writes it for a project on Bottle with a 6 px
 * card and a raised card shadow. The values stay in the JSON, so no colour
 * literal sits in the SPA's source.
 */
export const KIT = parseLook(kit);

/** A token's value in a mode, refused when the fixture lacks it. */
export function token(mode: "light" | "dark", name: string): string {
  const value = KIT.tokens[mode]?.[name];
  if (value === undefined) throw new Error(`Fixture lacks ${mode} ${name}`);
  return value;
}
