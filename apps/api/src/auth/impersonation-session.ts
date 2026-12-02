import { AsyncLocalStorage } from "node:async_hooks";

const admittedSession = new AsyncLocalStorage<string>();
const staticSessionLookup = new AsyncLocalStorage<"session" | "ended">();

export function withStaticSessionLookup<T>(work: () => T, ended = false): T {
  return staticSessionLookup.run(ended ? "ended" : "session", work);
}
export function withImpersonationSession<T>(
  sessionId: string,
  work: () => T,
): T {
  return admittedSession.run(sessionId, work);
}
export function inStaticSessionLookup(): boolean {
  return staticSessionLookup.getStore() !== undefined;
}
export function inEndedStaticLookup(): boolean {
  return staticSessionLookup.getStore() === "ended";
}
export function impersonationSessionAllowed(sessionId: string): boolean {
  return (
    admittedSession.getStore() === sessionId ||
    staticSessionLookup.getStore() === "session"
  );
}
