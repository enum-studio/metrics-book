// While the repository is private (apps/site/src/links.ts), a link to it
// leads nowhere. This rehype plugin keeps each such link's words and drops
// the link, so the pages read the same once the repository is public.
//
// It sees only the elements rehype builds from markdown: a markdown link and
// an HTML <a> written in a .md page. A raw JSX <a href> in an .mdx page and
// any link an .astro component renders never pass through rehype, so a link
// to the repository there gets through. apps/site's test_docs_markup.py reads
// every built docs page and fails on one; write repository links in markdown.

/** @param {string} repository the repository's address */
export function unlinkRepository(repository) {
  /** @param {unknown} href */
  function ours(href) {
    if (typeof href !== "string" || !href.startsWith(repository)) return false;
    const rest = href.slice(repository.length);
    return rest === "" || /^[/.#?]/.test(rest);
  }
  /** @param {{ type?: string, tagName?: string, properties?: { href?: unknown }, children?: object[] }} node */
  function unlink(node) {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      unlink(child);
      const element =
        /** @type {{ type?: string, tagName?: string, properties?: { href?: unknown }, children?: object[] }} */ (
          child
        );
      return element.type === "element" &&
        element.tagName === "a" &&
        ours(element.properties?.href)
        ? (element.children ?? [])
        : [child];
    });
  }
  return unlink;
}
