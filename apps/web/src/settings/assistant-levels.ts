/** What a person lets an assistant do in one app, in the words the consent page uses too. */
export const LEVELS = [
  ["off", "Off"],
  ["look", "Look"],
  ["ask", "Look and ask"],
] as const;
export type Level = (typeof LEVELS)[number][0];
export const LEVEL_WORDS = Object.fromEntries(LEVELS) as Record<Level, string>;
