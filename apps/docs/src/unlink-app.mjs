// A "Using Metrics Book" page links an app screen as app:/goals. Inside the
// app that is a link to the screen (apps/cli/src/metrics_book/app_guides.py);
// the docs site has no app, so this rehype plugin keeps the link's words and
// drops the link.

/** @param {unknown} href */
export function isAppLink(href) {
  return typeof href === "string" && href.startsWith("app:");
}

export function unlinkApp() {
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
        isAppLink(element.properties?.href)
        ? (element.children ?? [])
        : [child];
    });
  }
  return unlink;
}
