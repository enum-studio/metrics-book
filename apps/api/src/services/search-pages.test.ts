import { describe, expect, it } from "vitest";
import type { SearchAnchor } from "./search-shapes.js";
import { mergeHits, type PageHits } from "./search-pages.js";

const hit = (id: string, score: number): SearchAnchor => ({
  kind: id.startsWith("page:") ? "page" : "metric",
  id,
  name: id,
  summary: "",
  aliases: [],
  score,
  from_template: false,
});
const hits = (anchors: SearchAnchor[], truncated = false): PageHits => ({
  anchors,
  truncated,
});
const merged = (
  catalog: PageHits,
  pages: PageHits,
  options = { limit: 10, templates: false },
) => {
  const { anchors, truncated } = mergeHits(catalog, pages, options);
  return { ids: anchors.map(({ id }) => id), truncated };
};

describe("pages among the catalog's hits", () => {
  it("puts them by score, and a catalog hit first on a tie", () => {
    expect(
      merged(
        hits([hit("metric:a", 1), hit("metric:b", 0.1)]),
        hits([hit("page:x", 0.2), hit("page:y", 0.1)]),
      ),
    ).toEqual({
      ids: ["metric:a", "page:x", "metric:b", "page:y"],
      truncated: false,
    });
  });

  it("keeps to the limit and says that more match", () => {
    expect(
      merged(hits([hit("metric:a", 1)]), hits([hit("page:x", 0.2)]), {
        limit: 1,
        templates: false,
      }),
    ).toEqual({ ids: ["metric:a"], truncated: true });
  });

  it("offers a library template only when nothing of the project matches", () => {
    const library = hits([hit("template:shop@1/metric:a", 1)], true);
    const page = hits([hit("page:x", 0.2)]);
    expect(merged(library, page)).toEqual({
      ids: ["page:x"],
      truncated: false,
    });
    expect(merged(library, hits([]))).toEqual({
      ids: ["template:shop@1/metric:a"],
      truncated: true,
    });
    expect(merged(library, page, { limit: 10, templates: true }).ids).toEqual([
      "page:x",
      "template:shop@1/metric:a",
    ]);
  });
});
