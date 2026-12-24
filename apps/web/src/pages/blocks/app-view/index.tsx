/*
 * A piece of an app's own screen as a block of a page (D17): a frame on the
 * app's origin, drawn once the person scrolls near it. It stands in its own
 * box, so what goes wrong there leaves the rest of the page as it is.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  accountQueryReference,
  viewingQueryReference,
} from "../../../api/account-reference";
import { api, ApiError, read } from "../../../api/client";
import { onReader } from "../../../api/reader";
import { refreshMenu } from "../../../api/stale-menu";
import { drawableOrigin } from "../../../apps/address";
import { answeredFor } from "../../../apps/calls";
import { BridgedIframe, Later, useBridgedFrame } from "../../../apps/frame";
import {
  APP_GONE,
  APP_PAUSED,
  appGate,
  heldStop,
  holdStopped,
  useHeldStop,
  type Stopped,
} from "../../../apps/gate";
import { pastArrival } from "../../../reports/calls";
import { announce } from "../../../shell/announce";
import { useVacant } from "../../../shell/states";
import { shownTheme } from "../../../shell/theme";
import { PreviewIdentity } from "../../preview-context";
import { shellQuery } from "../../data";
import { usePdfLayout, usePrintMode } from "../../print-mode";
import { usePageDefinition } from "../records/data";
import type { BlockProps } from "../types";
import { notInView, viewCalls } from "./calls";
import {
  DEFAULT_HEIGHT,
  isDeclaredHeight,
  viewAddress,
  type LiveView,
  type ViewPage,
} from "./data";
import "../../../apps/apps.css";

/** How far ahead of the screen a view starts to load. */
const NEAR = "400px";

const said = (children: ReactNode) => (
  <p className="text-meta text-ink-secondary" data-live-note>
    {children}
  </p>
);

export default function AppView({ inputs, filters, parameter }: BlockProps) {
  // Nothing here is a figure to download.
  useVacant();
  const page: (ViewPage & { sections: unknown }) | undefined =
    usePageDefinition();
  const print = usePrintMode();
  const pdf = usePdfLayout();
  const preview = useContext(PreviewIdentity);
  const { view: from, height } = inputs;
  if (typeof from !== "string")
    throw new Error("A view's block names `view`, as <app>.<view>.");
  const view =
    page?.live_views !== undefined && Object.hasOwn(page.live_views, from)
      ? page.live_views[from]
      : undefined;
  const app = from.split(".", 1)[0];
  const label =
    view?.label ?? page?.live_left_out?.find((each) => each.app === app)?.label;
  // A page that names no app at all: the project has apps off.
  if (label === undefined) return null;
  if (print !== null || pdf || preview !== undefined)
    // Once for each app, at its first view.
    return firstOf(page?.sections, app) === from
      ? said(`A view from ${label} is not in this file.`)
      : null;
  if (view === undefined)
    return said(
      page?.live_tagged?.includes(from)
        ? `A view from ${label} is left out: what names this page is tagged.`
        : page?.live_unchecked?.includes(from)
          ? `A view from ${label} is left out: what names this page could not be checked. Reload the page to try again.`
          : `A view from ${label} is left out: you lack its permission.`,
    );
  const address = drawableOrigin(view.origin, window.location)
    ? viewAddress(view, parameter, filters)
    : null;
  if (address === null)
    return said(
      `A view from ${label} can't be shown: its address is not one this page may open.`,
    );
  return (
    <Shown
      view={view}
      address={address}
      height={isDeclaredHeight(height) ? height : DEFAULT_HEIGHT}
    />
  );
}

/** The first view of this app among the page's blocks. */
function firstOf(sections: unknown, app: string | undefined) {
  const held = Array.isArray(sections)
    ? (sections as { blocks: { app?: { view?: unknown } }[] }[])
    : [];
  return held
    .flatMap((section) => section.blocks)
    .map((block) => block.app?.view)
    .find(
      (view): view is string =>
        typeof view === "string" && view.split(".", 1)[0] === app,
    );
}

/** For a person on their own account alone: an app would show that person's own work. */
function Shown(props: { view: LiveView; address: string; height: number }) {
  const me = useQuery({ ...accountQueryReference, enabled: false });
  // The shell asks whom the browser views as; a block only reads its answer.
  const viewing = useQuery({ ...viewingQueryReference, enabled: false }).data;
  // The menu as this tab holds it, and what this view has learnt since.
  const menu = useQuery({ ...shellQuery, enabled: false }).data;
  const client = useQueryClient();
  const [stopped, setStopped] = useState<Stopped>();
  const app = props.view.app;
  const held = useHeldStop(client, app);
  // What another view of the app heard closes this one too, while it stands.
  if (held !== undefined && stopped === undefined) setStopped(held.why);
  const stop = useCallback(
    (why: Stopped) => {
      holdStopped(client, app, why);
      setStopped(why);
    },
    [client, app],
  );
  if (me.data !== undefined && me.data.kind !== "person") return null;
  if (viewing !== undefined && viewing !== null) return null;
  const person = viewing === null ? me.data?.id : undefined;
  const why = stopped ?? held?.why;
  const listed = menu?.apps?.find(({ name }) => name === app);
  // The menu lists an app by the decision that grants its views.
  const unlisted = menu !== undefined && listed === undefined;
  const gone = unlisted || why === "gone";
  const paused =
    !unlisted && (why === "paused" || listed?.paused !== undefined);
  // Left out, as a view the person may not see is. Trying again helps where
  // the menu could not be read, or has been read since and has the app open.
  if (paused || gone) {
    const again =
      held === undefined
        ? listed !== undefined && listed.paused === undefined
        : held.unread;
    return (
      <>
        {said(
          paused
            ? `A view from ${props.view.label} is left out: its app is paused.`
            : `A view from ${props.view.label} is left out: you can no longer open its app.`,
        )}
        {again && (
          <button
            type="button"
            className="mb-button mt-2"
            onClick={() => {
              void refreshMenu(client).then(() => {
                if (heldStop(client, app) !== undefined) return;
                const found = client
                  .getQueryData(shellQuery.queryKey)
                  ?.apps?.find(({ name }) => name === app);
                if (found !== undefined) setStopped(undefined);
              });
            }}
          >
            Try again
          </button>
        )}
      </>
    );
  }
  return (
    <div className="min-w-0">
      <h3 className="mb-2 font-medium text-ink">
        {props.view.label}{" "}
        <span className="text-meta font-normal text-ink-muted">live</span>
      </h3>
      <ViewBox key={person ?? ""} person={person} onStop={stop} {...props} />
    </div>
  );
}

/** Whether the box has come near the screen; it stays so. */
function useNear() {
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    if (near || box.current === null) return;
    const watch = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: NEAR },
    );
    watch.observe(box.current);
    return () => {
      watch.disconnect();
    };
  }, [near]);
  return { box, near };
}

/** The block's box, which keeps its height whatever stands in it. */
function ViewBox({
  view,
  address,
  height,
  person,
  onStop,
}: {
  view: LiveView;
  address: string;
  height: number;
  person: string | undefined;
  onStop: (why: Stopped) => void;
}) {
  const client = useQueryClient();
  const { box, near } = useNear();
  const [asked, setAsked] = useState<number>();
  const [attempt, setAttempt] = useState(0);
  // Another tab may have signed in as someone else: their frame goes at once.
  const [otherReader, setOtherReader] = useState(false);
  useEffect(() => {
    if (person === undefined) return;
    return onReader((now) => {
      if (now.startsWith(`person:${person}:`)) return;
      setOtherReader(true);
      void client.invalidateQueries({ queryKey: ["me"] });
    });
  }, [person, client]);

  const retry = () => {
    setAttempt((before) => before + 1);
  };
  const shown = near && person !== undefined && !otherReader;
  // The key and the filters stand in the frame's address, and a tab left open
  // holds rows and a page's answer, not the right to send them. The api is
  // asked for this view's token first; it is not kept, the view asks its own.
  const granted = useQuery({
    queryKey: ["view-grant", person, view, address, attempt],
    queryFn: async ({ signal }) => {
      await read(
        api.POST("/api/v1/apps/{name}/token", {
          params: { path: { name: view.app } },
          body: {
            person: person ?? "",
            origin: view.origin,
            visit: crypto.randomUUID(),
            part: view.view,
          },
          signal,
        }),
      );
      return true;
    },
    enabled: shown,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    meta: { keep: () => false },
  });
  const refused = granted.error instanceof ApiError ? granted.error : null;
  const stale = refused !== null && [403, 404, 409].includes(refused.status);
  const stoppedNow: Stopped | undefined =
    refused?.kind === APP_PAUSED
      ? "paused"
      : refused?.kind === APP_GONE
        ? "gone"
        : undefined;
  useEffect(() => {
    if (stoppedNow !== undefined) onStop(stoppedNow);
  }, [stoppedNow, onStop]);
  // The page's account of this reader is old: it is read again.
  useEffect(() => {
    if (!stale) return;
    void client.invalidateQueries({ queryKey: ["pages", "page"] });
    void refreshMenu(client);
  }, [stale, client]);

  return (
    <div
      ref={box}
      data-app-view
      className="relative w-full overflow-hidden"
      style={{ height: asked ?? height }}
    >
      {shown && granted.data === true && !stale && (
        <ViewFrame
          // One frame per person, app, view and address: any change is a new one.
          key={JSON.stringify([view, address, attempt])}
          view={view}
          address={address}
          person={person}
          onHeight={setAsked}
          onRetry={retry}
          onStop={onStop}
        />
      )}
      {shown && granted.isPending && (
        <Later>
          <div className="app-cover">
            <p role="status" className="text-ink-muted">
              Loading {view.label}
            </p>
          </div>
        </Later>
      )}
      {shown && granted.isError && (stale || granted.data === undefined) && (
        <div className="app-cover">
          <div role="alert">
            <p className="font-medium text-ink">
              {refused?.message ?? `${view.label} isn't answering`}
            </p>
            <button type="button" className="mb-button mt-2" onClick={retry}>
              Try again
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ViewFrame({
  view: declared,
  address,
  person,
  onHeight,
  onRetry,
  onStop,
}: {
  view: LiveView;
  address: string;
  person: string;
  onHeight: (height: number) => void;
  onRetry: () => void;
  onStop: (why: Stopped) => void;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { history } = useRouter();
  const [view] = useState(declared);
  const [src] = useState(() => view.origin + address);
  // What the policy's one reload for this origin is remembered by.
  const [app] = useState(() => ({ origin: view.origin, version: "view" }));
  const latest = useRef({ navigate, history, onHeight, onStop });
  useLayoutEffect(() => {
    latest.current = { navigate, history, onHeight, onStop };
  });

  const channel = useBridgedFrame(app, () => {
    let stale = false;
    const gate = appGate(view.app, answeredFor(person), (why) => {
      channel.bridge.current?.close();
      latest.current.onStop(why);
      void refreshMenu(client);
    });
    return {
      hello: () => ({
        theme: shownTheme(),
        language: document.documentElement.lang,
        path: address,
        permissions: [view.permission],
        labels: { [view.permission]: view.permission_label },
      }),
      calls: viewCalls({
        view,
        person,
        gate,
        focused: () => document.activeElement === channel.frame.current,
        arrived: pastArrival(),
        onOpen: (page) => {
          void latest.current.navigate({
            to: "/pages/$",
            params: { _splat: page },
          });
        },
        onOpenApp: (address) => {
          // As it is written: the router's own search turns `1.10` into `1.1`.
          latest.current.history.push(address);
        },
        onNotice: (text) => {
          announce(`${view.label}: ${text}`);
        },
        onHeight: (next) => {
          latest.current.onHeight(next);
        },
        // Once for this frame: the page's own answer says what stands now.
        onStale: () => {
          if (stale) return;
          stale = true;
          void client.invalidateQueries({ queryKey: ["pages", "page"] });
          void refreshMenu(client);
        },
      }),
      unlisted: notInView,
    };
  });
  const { phase } = channel;

  return (
    <>
      <BridgedIframe channel={channel} label={view.label} src={src} />
      {phase === "waiting" && (
        <Later>
          <div className="app-cover">
            <p role="status" className="text-ink-muted">
              Loading {view.label}
            </p>
          </div>
        </Later>
      )}
      {phase === "silent" && (
        <div className="app-cover">
          <div role="alert">
            <p className="font-medium text-ink">{view.label} isn't answering</p>
            <button type="button" className="mb-button mt-2" onClick={onRetry}>
              Try again
            </button>
          </div>
        </div>
      )}
      {phase === "blocked" && (
        <div className="app-cover">
          <div role="alert">
            <p className="font-medium text-ink">
              This page may not show {view.label}
            </p>
            <button
              type="button"
              className="mb-button mt-2"
              onClick={() => {
                location.reload();
              }}
            >
              Reload the page
            </button>
          </div>
        </div>
      )}
    </>
  );
}
