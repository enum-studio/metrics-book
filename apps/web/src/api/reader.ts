/**
 * The header naming whom an `/api/v1` answer was read for: kind, id and
 * access version, as `ownerOf` names an account (apps/api/src/access/reader-shape.ts).
 */
export const ANSWERED_FOR_HEADER = "x-answered-for";

const listeners = new Set<(reader: string) => void>();

/** Passes on whom an answer was read for, when it says. */
export function noteReader(response: Response) {
  hearReader(response.headers.get(ANSWERED_FOR_HEADER));
}

/** Passes on a reader an answer named elsewhere, as the HTML's page block does. */
export function hearReader(reader: string | null) {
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

/** The person in `kind:id:access_version`: a new access version is the same one. */
export const personOf = (reader: string) => reader.split(":", 2).join(":");

export class ReadForAnother extends Error {
  constructor() {
    super(
      "This file was not read for the person on this screen. Reload the page.",
    );
  }
}

/**
 * Whom an answer was read for, asked before anything of it is offered or
 * saved: the browser's session may be another person's by now. Throws for
 * anyone but `person`, and for a success that names nobody, as an open app
 * does (apps/calls.ts, `answeredFor`). A refusal that names nobody stands.
 */
export function readFor(answer: Response, person: string | undefined) {
  const reader = answer.headers.get(ANSWERED_FOR_HEADER);
  const named = reader === null ? undefined : personOf(reader);
  if (
    named === undefined ? answer.ok : person !== undefined && named !== person
  )
    throw new ReadForAnother();
  return named;
}
