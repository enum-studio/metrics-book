// The docs pages as src/lib/llms.ts reads them, from Starlight's collection.
import { getCollection } from "astro:content";
import { docsBase } from "../base.mjs";
import type { DocsPage } from "./llms";

export const BASE = docsBase();

export async function docsPages(): Promise<Map<string, DocsPage>> {
  // A draft page is left out, as Starlight leaves it out of the built pages.
  const entries = await getCollection("docs", (entry) => !entry.data.draft);
  return new Map(
    entries.map((entry) => [
      entry.id,
      {
        id: entry.id,
        title: entry.data.title,
        description: entry.data.description,
        body: entry.body ?? "",
        mdx: entry.filePath?.endsWith(".mdx") ?? false,
      },
    ]),
  );
}

/** The site's origin when the build has one, so links in the files are whole. */
export function originOf(site: URL | undefined): string {
  return site ? site.origin : "";
}
