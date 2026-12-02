import type { Implementation } from "@modelcontextprotocol/sdk/types.js";
import type { Brand } from "../brand/load.js";
import { BRAND_PREFIX } from "../brand/paths.js";
import { VERSION } from "../version.js";

/** The icons a client may show, in the order of the brand's files, each with its type and size. */
const ICONS = [
  { file: "favicon.svg", mimeType: "image/svg+xml", sizes: ["any"] },
  { file: "icon-192.png", mimeType: "image/png", sizes: ["192x192"] },
  { file: "icon-512.png", mimeType: "image/png", sizes: ["512x512"] },
] as const;

/**
 * What the connector says about itself in `serverInfo` (protocol 2025-11-25):
 * the brand's name as `title`, and its icons as absolute URLs under
 * PUBLIC_BASE_URL, since a client fetches them from wherever it runs. `name`
 * stays the product's, which clients use to tell servers apart.
 */
export function serverInfo(brand: Brand, baseUrl: URL): Implementation {
  return {
    name: "metrics-book",
    title: brand.name,
    version: VERSION,
    icons: ICONS.filter(({ file }) => brand.files.has(file)).map(
      ({ file, mimeType, sizes }) => ({
        src: new URL(`${BRAND_PREFIX}${file}`, baseUrl).href,
        mimeType,
        sizes: [...sizes],
      }),
    ),
  };
}
