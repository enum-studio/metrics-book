// The Build page's brand tile: the palettes turn every 2.8 seconds while in
// view, until someone picks one, and never under prefers-reduced-motion. The
// pressed palette paints the preview and names itself in stack.yml.
import { setUpPressed } from "../lib/pressed";

const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
for (const tile of document.querySelectorAll<HTMLElement>("[data-brand]")) {
  const made = tile.querySelector<HTMLElement>("[data-brand-made]");
  const name = tile.querySelector<HTMLElement>("[data-palette-name]");
  const group = tile.querySelector<HTMLElement>('[role="group"]');
  if (!made || !name || !group) continue;
  const swatches = [...group.querySelectorAll<HTMLButtonElement>("button")];
  setUpPressed(group, {
    every: 2800,
    still,
    onPress: (at) => {
      made.setAttribute("style", swatches[at].dataset.style ?? "");
      name.textContent = swatches[at].dataset.name ?? "";
    },
  });
}
