import { LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { ApiError } from "../api/client";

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

/** A refusal: what the rule measured and the one change that would pass, as the api said them. */
export function RefusalState({ error }: { error: ApiError }) {
  const { detail } = error;
  return (
    <section
      role="alert"
      data-refusal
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
  const demoWait = demoLimitWait(error);
  const demoLimit = demoWait !== null;
  const sentence =
    error instanceof ApiError
      ? error.message
      : "This page stopped because of a fault in its own code, not in your data.";
  return (
    <section
      role="alert"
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
      <button
        type="button"
        className="button mt-1"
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
