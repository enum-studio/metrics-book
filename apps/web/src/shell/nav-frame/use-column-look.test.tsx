import { act, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import type { FrameLook } from "../../pages/blocks/custom/look";
import type { Theme } from "../theme";
import { useColumnLook } from "./frame";

/*
 * A project's drawing is made anew whenever its look changes (frame.tsx), so a change of
 * theme may change the look once, and not at all where the column has the page's colours.
 */

const LOOK: FrameLook = {
  tokens: {
    light: { "--mb-surface": "#ffffff" },
    dark: { "--mb-surface": "#191e22" },
  },
  fonts: [],
};
/** The column's ground in each theme. */
type Ground = Readonly<Record<Theme, string>>;
const PAGE: Ground = { light: "#ffffff", dark: "#191e22" };
const BRAND: Ground = { light: "#163a2c", dark: "#0b2018" };

function Column({
  ground,
  shown,
  scheme,
  drawn,
}: {
  ground: Ground;
  shown: Theme;
  scheme: Theme;
  drawn: (FrameLook | Error)[];
}) {
  const column = useRef<HTMLDivElement>(null);
  const look = useColumnLook(LOOK, column, shown, scheme);
  useEffect(() => {
    drawn.push(look);
  }, [look, drawn]);
  return (
    <div
      ref={(element) => {
        element?.style.setProperty("--mb-surface", ground[shown]);
        column.current = element;
      }}
    />
  );
}

/** Every look the drawing is made with, in light, then dark, then light again. */
function looks(ground: Ground, schemeOf: (shown: Theme) => Theme) {
  const drawn: (FrameLook | Error)[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  for (const shown of ["light", "dark", "light"] as const)
    act(() => {
      root.render(
        <Column
          ground={ground}
          shown={shown}
          scheme={schemeOf(shown)}
          drawn={drawn}
        />,
      );
    });
  act(() => {
    root.unmount();
  });
  host.remove();
  return drawn;
}

it("keeps one look through every theme where the column has the page's colours", () => {
  expect(looks(PAGE, (shown) => shown)).toEqual([LOOK]);
});

it("changes the look once a theme in a sidebar of the brand's colour", () => {
  // Such a sidebar is a dark one in both themes.
  // The page's own look comes first, while the frame has not loaded yet.
  const [first, ...drawn] = looks(BRAND, () => "dark");
  expect(first).toBe(LOOK);
  expect(
    drawn.map((look) => !(look instanceof Error) && look.tokens.dark),
  ).toEqual([
    { "--mb-surface": BRAND.light },
    { "--mb-surface": BRAND.dark },
    { "--mb-surface": BRAND.light },
  ]);
});
