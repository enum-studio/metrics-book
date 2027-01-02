import { useQuery } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { accountQueryReference } from "../api/account-reference";
import { ApiError } from "../api/client";
import { queryRetryDelay } from "../api/query-retry";

/**
 * Told of each state that stands where content would, so what holds it knows
 * that nothing is drawn, such as a page's block, which then offers no
 * download. Returns the release.
 */
export const Vacant = createContext<(() => () => void) | undefined>(undefined);

/** Says that this stands where content would: a wait, an empty place or a failure. */
export function useVacant() {
  const vacant = useContext(Vacant);
  useLayoutEffect(() => vacant?.(), [vacant]);
}

/** Nothing at all, where a part has nothing to say to this reader. */
export function NothingDrawn() {
  useVacant();
  return null;
}

/** What a block says of itself: it still reads, or it read nothing. A block that says neither has something to show. */
export type Says = "waiting" | "empty";

/**
 * Takes a block's word and returns how to take it back. A page that leaves out
 * its empty sections sets it around each block (pages/empty-sections.ts);
 * undefined everywhere else.
 */
export const BlockSays = createContext<
  ((says: Says) => () => void) | undefined
>(undefined);

/** Says it for the block this is drawn in, for as long as it is drawn. */
export function useSays(says: Says | undefined) {
  const say = useContext(BlockSays);
  useLayoutEffect(
    () => (says === undefined ? undefined : say?.(says)),
    [say, says],
  );
}

/** Nothing to show yet: what is missing, then the one thing to do. A dashed outline holds the place of what will appear there. */
export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  useVacant();
  return (
    <section
      data-empty-state
      className="flex flex-col items-center gap-1 rounded-card border border-border bg-sunken px-6 py-10 text-center"
    >
      <h2 className="font-semibold text-ink">{title}</h2>
      <div className="max-w-(--measure) text-ink-secondary">{children}</div>
      {action !== undefined && <div className="mt-2">{action}</div>}
    </section>
  );
}

export function Loading({ what }: { what: string }) {
  useVacant();
  useSays("waiting");
  return (
    <p
      data-loading
      role="status"
      className="flex items-center gap-2 py-6 text-ink-muted"
    >
      <LoaderCircle
        size={14}
        strokeWidth={1.5}
        aria-hidden="true"
        className="motion-safe:animate-spin"
      />
      Loading {what}
    </p>
  );
}

/** What a screen reader hears while a limit holds a question back. */
export const BUSY = "Busy, trying again soon.";

/**
 * Why a wait is long: a limit was reached, and when the next try goes out.
 * `until` is that moment, in the clock of Date.now(). A screen reader hears it
 * once, not every second, from the live region this stands in. `told` is for one
 * that stands in none: its caller says `BUSY` in a region of its own.
 */
export function BusyLine({
  until,
  told = false,
}: {
  until: number;
  told?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const tick = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(tick);
    };
  }, [until]);
  const left = Math.ceil((until - now) / 1000);
  return (
    <p data-busy className="busy-line">
      {!told && <span className="sr-only">{BUSY}</span>}
      <span aria-hidden="true">
        {left > 0
          ? `Busy, trying again in ${String(left)} ${left === 1 ? "second" : "seconds"}.`
          : "Busy, trying again now."}
      </span>
    </p>
  );
}

/** The reads a part waits for, as React Query hands them out. */
export type Waits = readonly {
  failureCount: number;
  failureReason: unknown;
}[];

/** Says so when one of these reads was refused for a limit and is asked again. */
export function BusyReads({ waits }: { waits: Waits }) {
  const waiting = waits.find(
    ({ failureReason }) =>
      failureReason instanceof ApiError && failureReason.status === 429,
  );
  return waiting === undefined ? null : (
    // One more refusal is one more wait, counted from when it came.
    <BusyRead
      key={waiting.failureCount}
      refusals={waiting.failureCount}
      error={waiting.failureReason}
    />
  );
}

function BusyRead({ refusals, error }: { refusals: number; error: unknown }) {
  const [until] = useState(() => Date.now() + queryRetryDelay(refusals, error));
  return <BusyLine until={until} />;
}

/**
 * The query engine's own message. It can be long and carry a line of AQL
 * with a caret under it, so it keeps its line breaks, wraps any long word
 * and scrolls inside a bounded box instead of widening the page.
 */
export function EngineSaid({ text }: { text: string }) {
  return (
    <pre
      data-engine-detail
      aria-label="What the query engine said"
      tabIndex={0}
      className="mt-1 max-h-64 w-full max-w-full min-w-0 overflow-auto rounded border border-border bg-sunken p-2 whitespace-pre-wrap text-ink-secondary [overflow-wrap:anywhere]"
    >
      {text}
    </pre>
  );
}

/** A column's data reaches a policy tag it does not declare: locked for everyone. */
const LOCKED = "policy_tags.lineage_untagged";
export const LOCKED_TEXT =
  "Locked until your data team confirms who may see this data.";
export const isLocked = (error: unknown) =>
  error instanceof ApiError && error.kind === LOCKED;

/**
 * Data locked for every reader until the project declares who may see it. A
 * reader can do nothing about it, so they get one sentence; the column and the
 * fix are for an admin, under Details.
 */
function LockedState({ error }: { error: ApiError }) {
  // Read from the cache only: a page in a preview or export has no account.
  const { data: account } = useQuery({
    ...accountQueryReference,
    enabled: false,
  });
  return (
    <section
      data-refusal
      data-locked
      data-mb-sealed=""
      className="max-w-(--measure) min-w-0 py-2 text-meta text-ink-muted"
    >
      <p>{LOCKED_TEXT}</p>
      {account?.may_admin === true && (
        <details className="mt-1">
          <summary className="cursor-pointer">Details</summary>
          <div className="mt-1 grid gap-1 [overflow-wrap:anywhere]">
            <p>{error.message}</p>
            {error.detail?.suggestion != null && (
              <p>{error.detail.suggestion}</p>
            )}
            <p>
              <code>{error.kind}</code>
            </p>
          </div>
        </details>
      )}
    </section>
  );
}

/** A refusal: what the rule measured and the one change that would pass, as the api said them. */
export function RefusalState({ error }: { error: ApiError }) {
  useVacant();
  const { detail } = error;
  if (isLocked(error)) return <LockedState error={error} />;
  return (
    <section
      role="alert"
      data-refusal
      data-mb-sealed=""
      className="flex max-w-(--measure) flex-col items-start gap-1 py-6"
    >
      <h2 className="section-title">This is not available to you</h2>
      <p className="text-ink-secondary">{error.message}</p>
      {detail?.rule != null && (
        <p className="text-ink-secondary">{detail.rule}</p>
      )}
      {detail?.suggestion != null && (
        <p className="text-ink">{detail.suggestion}</p>
      )}
      {detail?.engine !== undefined && <EngineSaid text={detail.engine} />}
    </section>
  );
}

/** A 4xx the api answered with a refusal the person can act on. */
export function isRefusal(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

/** A failed request: the api's refusal when it refused, otherwise the plain error. */
export function RequestFailure({ error }: { error: Error | null }) {
  if (!error) return null;
  return isRefusal(error) ? (
    <RefusalState error={error} />
  ) : (
    <ErrorState error={error} />
  );
}

/** A public demo limit: the visitor can only wait, so say how long. */
export function demoLimitWait(error: unknown): string | null {
  if (
    !(error instanceof ApiError) ||
    !(
      (error.status === 429 &&
        (error.kind === "demo_rate_limited" || error.kind === "demo_busy")) ||
      (error.status === 503 && error.kind === "demo_disk_low")
    )
  )
    return null;
  return error.retryAfter === undefined
    ? "Try again in a moment."
    : `Try again in ${String(error.retryAfter)} ${error.retryAfter === 1 ? "second" : "seconds"}.`;
}

/** What went wrong in one sentence: the api's own, or a plain one for a fault in the page itself. */
export function ErrorState({
  error,
  retry,
}: {
  error: unknown;
  retry?: () => void;
}) {
  useVacant();
  const demoWait = demoLimitWait(error);
  const demoLimit = demoWait !== null;
  const sentence =
    error instanceof ApiError
      ? error.message
      : `This ${retry ? "part" : "page"} stopped because of a fault in its own code, not in your data.`;
  return (
    <section
      role="alert"
      data-mb-sealed=""
      className="flex max-w-(--measure) flex-col items-start gap-2 py-6"
    >
      <h2 className="section-title">
        {demoLimit ? "Demo temporarily busy" : "Something went wrong"}
      </h2>
      <p className="text-ink-secondary">
        {demoWait ?? sentence}
        {error instanceof ApiError && !demoLimit && (
          <>
            {" "}
            <code>{error.kind}</code>
          </>
        )}
      </p>
      {error instanceof ApiError && error.detail?.engine !== undefined && (
        <EngineSaid text={error.detail.engine} />
      )}
      <button
        type="button"
        className="mb-button mt-1"
        onClick={() => {
          if (retry) retry();
          else window.location.reload();
        }}
      >
        {retry ? "Try again" : "Reload the page"}
      </button>
    </section>
  );
}
