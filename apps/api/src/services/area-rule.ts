/** Whether a domain tag belongs to an area: the area's name or a dotted child of it. */
export const inArea = (domain: string | null, area: string) =>
  domain === area || domain?.startsWith(`${area}.`) === true;

/**
 * Whether the Metrics Book shows an area to one reader. An area that declares
 * its headline metrics is hidden when this reader may see none of them; one
 * that declares nothing is hidden when this reader may see none of its own.
 */
export function areaShown(
  area: { metrics?: readonly unknown[] | undefined },
  visibleDeclared: number,
  ownCount: number,
): boolean {
  if (area.metrics !== undefined) return visibleDeclared > 0;
  return ownCount > 0;
}
