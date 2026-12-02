import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The app's page links the same icons as the api's own pages
// (apps/api/src/brand/page.ts), all of them files mb brand writes. A browser
// that does not use the SVG asks for the ICO, and without a link it asks for
// /favicon.ico at the root, which is not public, so the tab shows no mark.
const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const ICONS = [
  { rel: "icon", type: "image/svg+xml", file: "favicon.svg" },
  { rel: "icon", type: "image/vnd.microsoft.icon", file: "favicon.ico" },
  { rel: "apple-touch-icon", type: "image/png", file: "apple-touch-icon.png" },
];

it("links every favicon the api's pages link, from /brand/", () => {
  const head = new DOMParser().parseFromString(
    read("../../index.html"),
    "text/html",
  ).head;
  const links = [
    ...head.querySelectorAll("link[rel~='icon'], link[rel='apple-touch-icon']"),
  ].map((link) => ({
    rel: link.getAttribute("rel"),
    type: link.getAttribute("type"),
    file: link.getAttribute("href")?.replace(/^\/brand\//, ""),
  }));
  expect(links).toEqual(ICONS);
  const page = read("../../../api/src/brand/page.ts");
  const brand = read("../../../cli/src/metrics_book/brand/icons.py");
  for (const { file } of ICONS) {
    expect(page).toContain(`file: "${file}"`);
    expect(brand).toContain(file);
  }
});
