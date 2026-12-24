/**
 * The project's own stylesheet for its pages, `/brand/project.css`
 * (docs/specs/2026-12-18-page-layouts.md, L3 and L5): one <link> in the head. A
 * new address is loaded beside the old one, which leaves once the new one is in,
 * so a deploy restyles an open page without a reload or a bare moment.
 */

/** The one address a link is made for; the api writes no other. */
const ADDRESS = /^\/brand\/project\.css\?v=[0-9a-f]{16}$/u;
const MARK = "data-project-styles";

const links = () => [
  ...document.head.querySelectorAll<HTMLLinkElement>(`link[${MARK}]`),
];

/** Shows the stylesheet at `url`, or none. Settles once the page draws with it. */
export function showProjectStyles(url: string | undefined): Promise<void> {
  const held = links();
  if (url === undefined || !ADDRESS.test(url)) {
    for (const link of held) link.remove();
    return Promise.resolve();
  }
  if (held.at(-1)?.getAttribute("href") === url) return Promise.resolve();
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = url;
  link.setAttribute(MARK, "");
  const settled = new Promise<void>((resolve) => {
    link.addEventListener("load", () => {
      for (const old of links()) {
        if (old === link) break;
        old.remove();
      }
      resolve();
    });
    // The page reads the same without it, so it is drawn in the look it has.
    link.addEventListener("error", () => {
      link.remove();
      resolve();
    });
  });
  document.head.append(link);
  return settled;
}

/** The address brand.json gives a document that asks no shell, such as an export. */
export function stylesAddress(brand: unknown): string | undefined {
  const styles: unknown =
    typeof brand === "object" && brand !== null
      ? Reflect.get(brand, "styles")
      : undefined;
  const url: unknown =
    typeof styles === "object" && styles !== null
      ? Reflect.get(styles, "url")
      : undefined;
  return typeof url === "string" ? url : undefined;
}
