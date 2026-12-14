import { queryOptions } from "@tanstack/react-query";
import { brandFont } from "../shell/brand";

/**
 * The project's own font files in a sandboxed frame. A report's font block and
 * a custom block's look name each file at the api's /brand/fonts/. The SDK
 * writes a content policy of its own into every frame, whose `font-src` is its
 * list of CDNs and `data:`, so the address never loads there. The app reads
 * the public file instead and writes it into the frame as a `data:` font, so
 * neither policy has to let the frame reach the api.
 */

/** A font file's address: brand.look's FILE_NAME under /brand/fonts/. */
export const OWN_FONT =
  "/brand/fonts/[a-z0-9]+(?:-[a-z0-9]+)*-(?:[1-9]00|regular|bold)(?:-italic)?\\.(?:woff2|woff|ttf|otf)";
const SOURCE = new RegExp(`url\\("(${OWN_FONT})"\\)`, "g");
// brand.assets.FONT_MAX_FILES. A generated document names each file once, so
// this bounds the files read and the places one is written.
const MAX_FONTS = 16;
const kind = (path: string) => path.slice(path.lastIndexOf(".") + 1);

/** Each file's address and its bytes in base64. */
export type OwnFonts = Readonly<Record<string, string>>;
const NONE: OwnFonts = {};

const base64 = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result;
      if (typeof url === "string") resolve(url.slice(url.lastIndexOf(",") + 1));
      else reject(new Error("The font file has no bytes"));
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error("The font file could not be read"));
    };
    reader.readAsDataURL(file);
  });

/** A file that does not load leaves its text in the next face of the stack. */
async function ownFont(path: string): Promise<[string, string][]> {
  try {
    return [[path, await base64(await brandFont(path, `font/${kind(path)}`))]];
  } catch {
    return [];
  }
}

/** The own font files a frame's document names, read once and shared by every frame. */
export const ownFontsQuery = (definition: string) => {
  const paths = [
    ...new Set(
      [...definition.matchAll(SOURCE)].flatMap(([, path]) => path ?? []),
    ),
  ]
    .sort()
    .slice(0, MAX_FONTS);
  return queryOptions({
    queryKey: ["own-fonts", paths],
    queryFn: async (): Promise<OwnFonts> =>
      Object.fromEntries((await Promise.all(paths.map(ownFont))).flat()),
    staleTime: Infinity,
    ...(paths.length === 0 && { initialData: NONE }),
  });
};

/** The document with each file that was read in place of its address. */
export function withOwnFonts(definition: string, fonts: OwnFonts) {
  let written = 0;
  return definition.replace(SOURCE, (address, path: string) => {
    const bytes = Object.hasOwn(fonts, path) ? fonts[path] : undefined;
    if (bytes === undefined || written === MAX_FONTS) return address;
    written += 1;
    return `url("data:font/${kind(path)};base64,${bytes}")`;
  });
}
