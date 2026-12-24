import { afterEach, expect, it } from "vitest";
import { showProjectStyles, stylesAddress } from "./project-styles";

const address = (digit: string) => `/brand/project.css?v=${digit.repeat(16)}`;
const links = () => [
  ...document.head.querySelectorAll<HTMLLinkElement>(
    "link[data-project-styles]",
  ),
];
const hrefs = () => links().map((link) => link.getAttribute("href"));

afterEach(() => {
  void showProjectStyles(undefined);
});

it("keeps the old stylesheet until the new one is in", async () => {
  const first = showProjectStyles(address("a"));
  links()[0]?.dispatchEvent(new Event("load"));
  await first;
  await showProjectStyles(address("a"));
  expect(hrefs()).toEqual([address("a")]);

  const second = showProjectStyles(address("b"));
  expect(hrefs()).toEqual([address("a"), address("b")]);
  links()[1]?.dispatchEvent(new Event("load"));
  await second;
  expect(hrefs()).toEqual([address("b")]);
});

it("keeps what it has when the new one does not load", async () => {
  const first = showProjectStyles(address("a"));
  links()[0]?.dispatchEvent(new Event("load"));
  await first;
  const second = showProjectStyles(address("b"));
  links()[1]?.dispatchEvent(new Event("error"));
  await second;
  expect(hrefs()).toEqual([address("a")]);
});

it("links the api's own address and no other", async () => {
  for (const url of [
    "https://outside.example/brand/project.css?v=aaaaaaaaaaaaaaaa",
    "//outside.example/brand/project.css?v=aaaaaaaaaaaaaaaa",
    "/brand/project.css",
    "/brand/look.css?v=aaaaaaaaaaaaaaaa",
    `${address("a")}&next=1`,
  ]) {
    await showProjectStyles(url);
    expect(links(), url).toEqual([]);
  }
});

it("reads the address from brand.json, or none", () => {
  expect(stylesAddress({ styles: { url: address("a") } })).toBe(address("a"));
  for (const brand of [{}, null, { styles: null }, { styles: { url: 1 } }])
    expect(stylesAddress(brand)).toBeUndefined();
});
