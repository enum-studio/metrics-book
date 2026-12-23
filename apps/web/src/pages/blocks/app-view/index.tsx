/*
 * A piece of an app's own screen as a block of a page (D17): a frame on the
 * app's origin, drawn once the person scrolls near it. It stands in its own
 * box, so what goes wrong there leaves the rest of the page as it is.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { accountQueryReference } from "../../../api/account-reference";
import { onReader } from "../../../api/reader";
import { refreshMenu } from "../../../api/stale-menu";
import { drawableOrigin } from "../../../apps/address";
import { BridgedIframe, Later, useBridgedFrame } from "../../../apps/frame";
import { pastArrival } from "../../../reports/calls";
import { announce } from "../../../shell/command-menu";
import { useVacant } from "../../../shell/states";
import { shownTheme } from "../../../shell/theme";
import { useViewing } from "../../../shell/viewing";
import { PreviewIdentity } from "../../preview-context";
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
    return said(`A view from ${label} is not in this file.`);
  if (view === undefined)
    return said(
      page?.live_tagged?.includes(from)
        ? `A view from ${label} is left out: what names this page is tagged.`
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

/** For a person on their own account alone: an app would show that person's own work. */
function Shown(props: { view: LiveView; address: string; height: number }) {
  const me = useQuery({ ...accountQueryReference, enabled: false });
  const viewing = useViewing();
  if (me.data !== undefined && me.data.kind !== "person") return null;
  if (viewing.data !== undefined && viewing.data !== null) return null;
  const person = viewing.data === null ? me.data?.id : undefined;
  return (
    <div className="min-w-0">
      <h3 className="mb-2 font-medium text-ink">
        {props.view.label}{" "}
        <span className="text-meta font-normal text-ink-muted">live</span>
      </h3>
      <ViewBox key={person ?? ""} person={person} {...props} />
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
}: {
  view: LiveView;
  address: string;
  height: number;
  person: string | undefined;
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

  return (
    <div
      ref={box}
      data-app-view
      className="relative w-full overflow-hidden"
      style={{ height: asked ?? height }}
    >
      {near && person !== undefined && !otherReader && (
        <ViewFrame
          // One frame per person, app, view and address: any change is a new one.
          key={JSON.stringify([view, address, attempt])}
          view={view}
          address={address}
          person={person}
          onHeight={setAsked}
          onRetry={() => {
            setAttempt((before) => before + 1);
          }}
        />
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
}: {
  view: LiveView;
  address: string;
  person: string;
  onHeight: (height: number) => void;
  onRetry: () => void;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [view] = useState(declared);
  const [src] = useState(() => view.origin + address);
  // What the policy's one reload for this origin is remembered by.
  const [app] = useState(() => ({ origin: view.origin, version: "view" }));
  const latest = useRef({ navigate, onHeight });
  useLayoutEffect(() => {
    latest.current = { navigate, onHeight };
  });

  const channel = useBridgedFrame(app, () => {
    let stale = false;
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
        arrived: pastArrival(),
        onOpen: (page) => {
          void latest.current.navigate({
            to: "/pages/$",
            params: { _splat: page },
          });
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
