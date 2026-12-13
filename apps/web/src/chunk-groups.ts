/**
 * The chunks the build puts the app's code in (vite.config.ts). Every file
 * is a request the api answers in turn, beside the open page's read, so a
 * page screen loads a few chunks, not one per shared module.
 *
 * Each module goes in the first group that reaches it through static
 * imports: what the entry loads on every screen, then a page screen's own
 * code, ECharts with the line chart, the custom block's host and markdown. A
 * group takes its modules' imports that no earlier group took, so a module
 * both the page and a renderer import is the page's, which a page loads
 * anyway; a screen that imports one of these modules loads its chunk whole.
 * Anything else, such as another screen's own code, the bundler splits as it
 * would.
 */

/** What the bundler knows of a module: whether it is an entry, and who imports it statically. */
export type ModuleGraph = (
  id: string,
) => { isEntry: boolean; importers: readonly string[] } | null;

/** The renderer modules a page's blocks load on first use (pages/blocks/renderers.ts). */
export type Renderers = { line: string; markdown: string; custom: string };

/** The groups in order, each with the module whose static imports it takes. */
export function groupRoots(page: string, renderers: Renderers) {
  return [
    ["app-start", undefined],
    ["page", page],
    ["charts", renderers.line],
    ["custom", renderers.custom],
    ["markdown", renderers.markdown],
  ] as const;
}

/**
 * The group of `id`: "app-start" when an entry imports it statically, else
 * the first group whose root does, else none. `skip` is a module of its own,
 * such as the boot script.
 */
export function groupOf(
  id: string,
  graph: ModuleGraph,
  roots: ReturnType<typeof groupRoots>,
  skip: string,
): string | undefined {
  if (id.endsWith(skip)) return undefined;
  const reached = new Set<string>();
  // A Set visits newly added importers once, including in cycles.
  const importers = new Set([id]);
  for (const importer of importers) {
    const info = graph(importer);
    if (info?.isEntry === true) return "app-start";
    for (const [group, root] of roots)
      if (root !== undefined && importer.endsWith(root)) reached.add(group);
    for (const parent of info?.importers ?? []) importers.add(parent);
  }
  return roots.find(([group]) => reached.has(group))?.[0];
}

/** The bundler's code-splitting groups, earlier ones first. */
export function chunkGroups(skip: string, page: string, renderers: Renderers) {
  const roots = groupRoots(page, renderers);
  // Each group asks of every module; the answer is the same for all of them.
  const known = new Map<string, string | undefined>();
  return roots.map(([group], index) => ({
    name: (id: string, context: { getModuleInfo: ModuleGraph }) => {
      if (!known.has(id))
        known.set(
          id,
          groupOf(id, (each) => context.getModuleInfo(each), roots, skip),
        );
      return known.get(id) === group ? group : null;
    },
    priority: roots.length - index,
  }));
}
