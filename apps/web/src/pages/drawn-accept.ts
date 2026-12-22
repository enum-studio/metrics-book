/**
 * Whether a page read's drawn metrics are the ones to show: an isolated
 * preview or export client reads the page as the identity it was made for, so
 * its answer is that identity's; elsewhere the answer must be the signed-in
 * reader's, or a drawing would say what another reader may see.
 */
export function acceptedDrawn<T extends { viewer: unknown }>(
  drawn: T | undefined,
  previewed: boolean,
  viewer: unknown,
): T | undefined {
  if (drawn === undefined) return undefined;
  return previewed || drawn.viewer === viewer ? drawn : undefined;
}
