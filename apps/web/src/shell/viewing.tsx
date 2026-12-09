import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, ApiError, read } from "../api/client";
import { forgetKept } from "../api/kept-answers";
import type { components } from "../api/schema";
import { clearShared } from "../pages/shared-filters";
import { meQuery } from "./theme";

/** A browser session's view as another person: who, as whom, for how long. */
export type Viewing = Pick<
  Extract<
    NonNullable<components["schemas"]["ImpersonationContext"]>,
    { target: unknown }
  >,
  "actor" | "target" | "remaining_seconds"
>;

/**
 * Whom this browser views as: null on its own account, "ended" once the view
 * ran out or lost its permission, when the api refuses everything but Return.
 */
export const viewingQuery = queryOptions({
  queryKey: ["viewing-as"],
  queryFn: async (): Promise<Viewing | "ended" | null> => {
    try {
      const context = await read(
        api.GET("/api/auth/impersonation/context", {
          baseUrl: location.origin,
        }),
      );
      if (context === null) return null;
      return "ended" in context ? "ended" : context;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.kind === "access.impersonation_read_only") return "ended";
      // A view belongs to a session, so a browser without one views as nobody.
      if (error.status === 401) return null;
      throw error;
    }
  },
  // The server ends the view at its deadline; asking again shows that.
  refetchInterval: (query) =>
    typeof query.state.data === "object" && query.state.data !== null
      ? 30_000
      : false,
});

/**
 * Whether this browser views as someone else. Asked of every visitor but the
 * public demo's anonymous one, whether or not reading the person worked: once
 * a view ends, even that is refused.
 */
export function useViewing() {
  const me = useQuery(meQuery);
  return useQuery({
    ...viewingQuery,
    enabled:
      me.isError || (me.data !== undefined && me.data.kind !== "anonymous"),
  });
}

/**
 * Opens that person's home as they see it, once the api allows it. The
 * admin's shared filter values stay behind, so the view starts clean.
 */
export async function viewAs(personId: string) {
  await read(
    api.POST("/api/auth/impersonation/start", {
      baseUrl: location.origin,
      body: { person_id: personId },
    }),
  );
  clearShared();
  forgetKept();
  window.location.assign("/");
}

/**
 * Back to the admin's own session, or to sign-in when that has ended. Filter
 * values set while viewing as the other person are forgotten either way.
 */
export async function returnToOwnAccount() {
  clearShared();
  forgetKept();
  const { return_to } = await read(
    api.POST("/api/auth/impersonation/stop", {
      baseUrl: location.origin,
      body: {},
    }),
  );
  window.location.assign(return_to);
}

/** Minutes left, counted down from the server's answer between its checks. */
function useMinutesLeft(
  viewing: Viewing | "ended" | null | undefined,
  answered: number,
) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 5000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  if (typeof viewing !== "object" || viewing === null) return null;
  const left = viewing.remaining_seconds - (now - answered) / 1000;
  return Math.max(0, Math.ceil(left / 60));
}

/**
 * Above every screen while an admin views as another person: whom, that it
 * is read only, the time left, and the way back. The navigation sits below it.
 */
export function ViewingBanner() {
  const { data: viewing, errorUpdatedAt, dataUpdatedAt } = useViewing();
  const queryClient = useQueryClient();
  const minutes = useMinutesLeft(viewing, dataUpdatedAt);
  const back = useMutation({ mutationFn: returnToOwnAccount });
  // The server may hold a view this browser never heard of: once a check has
  // failed and none has answered, say so, with Return, through any retry.
  const unchecked = viewing === undefined && errorUpdatedAt > 0;
  const shown = unchecked || (viewing !== undefined && viewing !== null);
  useEffect(() => {
    document.documentElement.classList.toggle("viewing-as", shown);
    return () => {
      document.documentElement.classList.remove("viewing-as");
    };
  }, [shown]);
  useEffect(() => {
    if (minutes === 0)
      void queryClient.invalidateQueries({ queryKey: viewingQuery.queryKey });
  }, [minutes, queryClient]);
  // A screen refused as read only may mean the view has ended: ask at once.
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (
          event.type === "updated" &&
          event.action.type === "error" &&
          event.action.error instanceof ApiError &&
          event.action.error.kind === "access.impersonation_read_only" &&
          event.query.queryHash !== JSON.stringify(viewingQuery.queryKey)
        )
          void queryClient.invalidateQueries({
            queryKey: viewingQuery.queryKey,
          });
      }),
    [queryClient],
  );
  if (!shown) return null;
  return (
    <div
      role="status"
      className="sticky top-0 z-30 flex h-(--viewing-bar) items-center gap-3 bg-accent px-3 text-accent-ink"
    >
      <p className="min-w-0 flex-1 sm:truncate">
        {viewing === undefined ? (
          <>
            <span className="block sm:inline">
              Your view as another person could not be checked.
            </span>{" "}
            <span className="block sm:inline">Return if you started one.</span>
          </>
        ) : viewing === "ended" ? (
          "Your view as another person has ended."
        ) : (
          <>
            <span className="block truncate sm:inline">
              Viewing as <strong>{viewing.target.email}</strong>.
            </span>{" "}
            <span className="block sm:inline">
              Read only.{" "}
              {minutes === 1 ? "1 minute" : `${String(minutes)} minutes`} left.
            </span>
            <span className="hidden lg:inline">
              {" "}
              You are signed in as {viewing.actor.email}.
            </span>
          </>
        )}
      </p>
      {back.error !== null && (
        <span role="alert" className="hidden font-medium sm:inline">
          {back.error.message}
        </span>
      )}
      <button
        type="button"
        className="mb-button shrink-0"
        disabled={back.isPending}
        aria-label="Return to your account"
        onClick={() => {
          back.mutate();
        }}
      >
        <span>
          Return<span className="hidden sm:inline"> to your account</span>
        </span>
      </button>
    </div>
  );
}
