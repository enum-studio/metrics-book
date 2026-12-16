import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { applyBrand, parseBrand, type Brand } from "./brand";
import { DEFAULT_LOOK } from "./brand-look.fixture";

/** Acme's brand in the sample shop's look, put on the page as the app's start
 * does it. Its settings are in the head that sampleLook() in test-palettes.ts
 * writes. */
export function sampleBrand(own: { kit?: unknown } = {}): Brand {
  const written = document.getElementById("sample-look")?.textContent;
  if (!written) throw new Error("The page needs sampleLook() in its head");
  const brand = parseBrand({
    name: "Acme",
    paths: {},
    ...DEFAULT_NUMBER_BRAND,
    ...DEFAULT_LOOK,
    ...(JSON.parse(written) as object),
    ...own,
  });
  applyBrand(brand);
  return brand;
}
