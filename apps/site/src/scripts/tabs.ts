// Sets up every tab list on the page (src/lib/tabs.ts).
import { setUpTabs } from "../lib/tabs";

const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
for (const root of document.querySelectorAll<HTMLElement>("[data-tabs]"))
  setUpTabs(root, { still });
