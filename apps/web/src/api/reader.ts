/**
 * The header naming whom an `/api/v1` answer was read for: kind, id and
 * access version, as `ownerOf` names an account (apps/api/src/access/reader-shape.ts).
 */
export const ANSWERED_FOR_HEADER = "x-answered-for";

const listeners = new Set<(reader: string) => void>();

/** Passes on whom an answer was read for, when it says. */
export function noteReader(response: Response) {
  const reader = response.headers.get(ANSWERED_FOR_HEADER);
  if (reader === null) return;
  for (const listener of listeners) listener(reader);
}

/** Hears whom each answer from now on was read for. Returns a stop. */
export function onReader(listener: (reader: string) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
