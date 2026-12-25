import { useQuery } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { accountQueryReference } from "../api/account-reference";
import { ApiError } from "../api/client";
import { demoLimitWait, EngineSaid } from "../shell/states";

/**
 * Tells the page that a block could not draw because of `error`, or, with
 * `undefined`, that it no longer fails. Undefined outside a page's sections,
 * where a block says what went wrong itself. `again` says the block has a Try
 * again button.
 */
export type ReportFailure = (
  block: string,
  error: unknown,
  again?: boolean,
) => void;
type Failure = { error: unknown; again: boolean };

export const PageFailures = createContext<ReportFailure | undefined>(undefined);

/** What a reader is told about a failure: its title and the one thing to do. */
export type ReaderNotice = { title: string; text: string };

const NOT_SHOWN = "These numbers can't be shown right now";

/**
 * The calm sentence for a failure, in the reader's words. The api's own
 * sentence and code are for the people who keep the data, so they stay out
 * of it; an admin reads them under Details. Where the block has a Try again
 * button (`again`), it names that and not a reload.
 */
export function readerNotice(error: unknown, again = false): ReaderNotice {
  const wait = demoLimitWait(error);
  if (wait !== null) return { title: "Demo temporarily busy", text: wait };
  if (!(error instanceof ApiError))
    return {
      title: "Part of this page couldn't be drawn",
      text: `${again ? 'Press "Try again" in its place' : "Reload the page"}. If it keeps happening, tell your data team.`,
    };
  if (error.kind === "unreachable")
    return {
      title: NOT_SHOWN,
      text: `The server could not be reached. Check your connection, then ${again ? 'press "Try again"' : "reload the page"}.`,
    };
  if (error.status >= 500 || error.kind === "unavailable")
    return {
      title: NOT_SHOWN,
      text: "Try again in a few minutes. If it keeps happening, tell your data team.",
    };
  return {
    title: "Part of this page can't be shown",
    text: "Its definition asks for something the data does not offer. Tell your data team.",
  };
}

type Technical = {
  kind: string;
  message: string;
  engine: string | undefined;
  places: number;
};
type Group = ReaderNotice & { technical: Technical[] };

function grouped(failures: ReadonlyMap<string, Failure>): Group[] {
  const groups = new Map<string, Group>();
  for (const { error, again } of failures.values()) {
    const notice = readerNotice(error, again);
    const key = `${notice.title}\n${notice.text}`;
    const group = groups.get(key) ?? { ...notice, technical: [] };
    groups.set(key, group);
    const kind = error instanceof ApiError ? error.kind : "page_fault";
    const message =
      error instanceof Error ? error.message : "The page's own code failed.";
    const engine = error instanceof ApiError ? error.detail?.engine : undefined;
    const same = group.technical.find(
      (entry) =>
        entry.kind === kind &&
        entry.message === message &&
        entry.engine === engine,
    );
    if (same) same.places += 1;
    else group.technical.push({ kind, message, engine, places: 1 });
  }
  return [...groups.values()];
}

function Notice({ group, admin }: { group: Group; admin: boolean }) {
  return (
    <section
      role="alert"
      data-page-failure
      data-mb-sealed=""
      className="mb-notice flex flex-col items-start gap-2"
    >
      <p>
        <strong>{group.title}.</strong> {group.text}
      </p>
      {admin && (
        <details data-failure-details className="w-full min-w-0">
          <summary className="cursor-pointer">Details</summary>
          <ul className="mt-2 grid gap-2">
            {group.technical.map((entry) => (
              <li
                key={`${entry.kind}\n${entry.message}\n${entry.engine ?? ""}`}
                className="min-w-0 [overflow-wrap:anywhere]"
              >
                <code>{entry.kind}</code> {entry.message}{" "}
                <span className="text-meta">
                  (
                  {entry.places === 1
                    ? "1 place"
                    : `${String(entry.places)} places`}{" "}
                  on this page)
                </span>
                {entry.engine !== undefined && (
                  <EngineSaid text={entry.engine} />
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/**
 * Collects the failures of the blocks under it and says each distinct one
 * once, above them, in the reader's words. A failed block keeps its place
 * with a quiet line instead of its own error.
 */
export function PageFailureNotices({ children }: { children: ReactNode }) {
  const [failures, setFailures] = useState<ReadonlyMap<string, Failure>>(
    () => new Map(),
  );
  const report = useCallback<ReportFailure>((block, error, again = false) => {
    setFailures((previous) => {
      const was = previous.get(block);
      if (was?.error === error && (was === undefined || was.again === again))
        return previous;
      const next = new Map(previous);
      if (error === undefined) next.delete(block);
      else next.set(block, { error, again });
      return next;
    });
  }, []);
  // Read from the cache only: a page in a preview or export has no account.
  const { data: account } = useQuery({
    ...accountQueryReference,
    enabled: false,
  });
  const groups = useMemo(() => grouped(failures), [failures]);
  return (
    <PageFailures.Provider value={report}>
      {groups.length > 0 && (
        <div
          data-page-failures
          data-mb-sealed=""
          className="mb-(--density-gap) grid gap-2"
        >
          {groups.map((group) => (
            <Notice
              key={`${group.title}\n${group.text}`}
              group={group}
              admin={account?.may_admin === true}
            />
          ))}
        </div>
      )}
      {children}
    </PageFailures.Provider>
  );
}
