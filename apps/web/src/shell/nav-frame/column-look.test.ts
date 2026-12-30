import { expect, it } from "vitest";
import { frameHead, type FrameLook } from "../../pages/blocks/custom/look";
import { coloursOf, lookIn } from "./column-look";

const LOOK: FrameLook = {
  tokens: {
    light: { "--mb-surface": "#ffffff", "--mb-space-1": "4px" },
    dark: { "--mb-surface": "#191e22", "--mb-space-1": "4px" },
  },
  fonts: [],
};
const column = (values: Record<string, string>) =>
  coloursOf((name) => values[name] ?? "");

it("draws in the colours of the column, and keeps the rest of the look", () => {
  const drawn = lookIn(LOOK, "dark", column({ "--mb-surface": " #163a2c" }));
  expect(drawn.tokens.dark).toEqual({
    "--mb-surface": "#163a2c",
    "--mb-space-1": "4px",
  });
  expect(drawn.tokens.light).toBe(LOOK.tokens.light);
  expect(frameHead(drawn)).toContain("--mb-surface: #163a2c;");
});

it("is the same look where the column has the page's colours", () => {
  expect(lookIn(LOOK, "light", column({ "--mb-surface": "#ffffff" }))).toBe(
    LOOK,
  );
  expect(lookIn(LOOK, "light", column({}))).toBe(LOOK);
});

it("takes a plain colour of a sidebar's role and nothing else", () => {
  expect(
    column({
      "--mb-surface": "#163a2c</style>",
      "--mb-ink": "url(https://example.com)",
      "--mb-border": "#ffffff29",
      "--mb-font-text": "#ffffff",
    }),
  ).toEqual({ "--mb-border": "#ffffff29" });
});
