/** @param {string} base */
export function rewriteDocsLinks(base) {
  /** @param {unknown} href */
  function link(href) {
    return typeof href === "string" && href.startsWith("/docs/")
      ? `${base.replace(/\/$/, "")}/${href.slice(6)}`
      : href;
  }
  /** @param {{ properties?: { href?: unknown }, name?: string, value?: unknown, attributes?: object[], children?: object[] }} node */
  function rewrite(node) {
    if (node.properties) node.properties.href = link(node.properties.href);
    if (node.name === "href") node.value = link(node.value);
    node.attributes?.forEach(rewrite);
    node.children?.forEach(rewrite);
  }
  return rewrite;
}
