import { DEFAULT_LOOK } from "./brand-look.fixture";

const written = document.getElementById("sample-look")?.textContent;
if (!written) throw new Error("The page needs sampleLook() in its head");

/** The sample shop's look fields of brand.json, from the head that sampleLook()
 * in test-palettes.ts writes. */
export const SAMPLE_LOOK: typeof DEFAULT_LOOK = {
  ...DEFAULT_LOOK,
  ...(JSON.parse(written) as Partial<typeof DEFAULT_LOOK>),
};
