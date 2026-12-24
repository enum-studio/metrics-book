import type { NumberBrand } from "@metrics-book/charts";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { pastArrival } from "../reports/calls";
import { Loading } from "../shell/states";
import { shownTheme, useShownTheme } from "../shell/theme";
import { openBridge, type Bridge } from "./bridge";
import type { Confirm } from "../reports/calls";
import { answeredFor, appCalls, type AppSend } from "./calls";
import type { ShellApp } from "./contract";
import type { AppName } from "./metric-words";
import { AppNameCard } from "./name-card";
import { appGate, type Stopped } from "./gate";
import { framesBlocked, reloadOnce } from "./policy";
import { onSigningOut } from "./signing-out";
import { tokenCall, type TokenFailure } from "./token";

/** A page that is quick to answer never flashes a loading line. */
const LOADING_AFTER_MS = 300;
/** No hello for this long, and the app is not answering. */
export const SILENT_AFTER_MS = 10_000;

/**
 * What the frame may do (D11). `allow-same-origin` gives the app its own
 * origin, never ours: `drawableOrigin` has checked that they differ. It may not
 * move this window, nor fill the screen.
 */
export const SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox";

/** Draws what it holds once a moment has passed. */
export function Later({ children }: { children: ReactNode }) {
  const [due, setDue] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDue(true);
    }, LOADING_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  return due ? children : null;
}

/** What the shell says in an app's place, as large as what it says in place of the whole screen (page.tsx). */
function AppState({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section role="alert">
      <h2 className="page-title">{title}</h2>
      {children}
    </section>
  );
}

function NotAnswering({
  label,
  onRetry,
}: {
  label: string;
  onRetry: () => void;
}) {
  return (
    <AppState title={`${label} isn't answering`}>
      <p className="page-note">
        The app runs on its own server, and no answer came from it. Everything
        else in here works as usual.
      </p>
      <button type="button" className="mb-button mt-4" onClick={onRetry}>
        Try again
      </button>
    </AppState>
  );
}

/** The api refused to say who the person is to the app, and again for a menu it had just answered. */
export function Unconfirmed({
  label,
  onRetry,
}: {
  label: string;
  onRetry: () => void;
}) {
  return (
    <AppState title={`Your access to ${label} was not confirmed`}>
      <p className="page-note">
        Metrics Book lists the app for you, but twice did not confirm that you
        may use it. The app itself is not at fault. Try again in a moment. If
        that does not help, ask the people who run Metrics Book here about your
        access to it.
      </p>
      <button type="button" className="mb-button mt-4" onClick={onRetry}>
        Try again
      </button>
    </AppState>
  );
}

/** The app was stopped, and the menu has not been read since: no frame. */
export function Closed({
  label,
  why,
  onRetry,
}: {
  label: string;
  why: Stopped;
  onRetry: () => void;
}) {
  return (
    <AppState title={`${label} is closed`}>
      <p className="page-note">
        Metrics Book said{" "}
        {why === "paused"
          ? "this app is paused"
          : "you may no longer open this app"}
        , and has not checked again since. Try again in a moment.
      </p>
      <button type="button" className="mb-button mt-4" onClick={onRetry}>
        Try again
      </button>
    </AppState>
  );
}

/** The browser refused to draw the app, and a fresh document did not change that. */
function Blocked({ label }: { label: string }) {
  return (
    <AppState title={`This page may not show ${label}`}>
      <p className="page-note">
        Your browser blocked the app, because the address it answers at is not
        one this page may show. Reload the page to try again. If that does not
        help, ask the people who run Metrics Book here to check the app's{" "}
        <code>origin</code>.
      </p>
      <button
        type="button"
        className="mb-button mt-4"
        onClick={() => {
          location.reload();
        }}
      >
        Reload the page
      </button>
    </AppState>
  );
}

export type FrameEvents = {
  onTitle: (title: string) => void;
  onPath: (address: string) => void;
  onUnsaved: (unsaved: boolean) => void;
  onNotice: (text: string) => void;
  onOpen: (page: string) => void;
  /** Another app, at an address of ours. */
  onOpenApp: (address: string) => void;
  /** The api gave the app a token. */
  onToken: () => void;
  /** The api says the person holds something else than the screen was told. */
  onPermissions: () => void;
  onFailure: (failure: TokenFailure) => void;
  /** The api or the menu says the app is paused or gone. */
  onStopped: (why: Stopped) => void;
  /** The shell's own dialog, which every action of an app asks in. */
  confirm: Confirm;
  /** The app queued a send. */
  onSent: (send: AppSend) => void;
  /** The api refused an action of the app's, in words for the person. */
  onRefused: (label: string, message: string) => void;
  /** The app's server asked for a permission the person lacks. */
  onMissing: (label: string, message: string) => void;
  /** Whether a panel or a dialog of the shell's stands over the frame. */
  covered: () => boolean;
  /** The project's locale and currency, for the app's `mb.format` and `mb.change`. */
  brand?: () => Promise<NumberBrand>;
};

/** What one frame's port answers, as whoever opens the frame builds it. */
export type Wired = Pick<
  Parameters<typeof openBridge>[0],
  "hello" | "calls" | "unlisted"
> & {
  /** Another document, or none: what the one before it said of itself is gone. */
  onDocument?: () => void;
};

/**
 * The channel of one frame and how far it has got: an app's own screen and a
 * view on a page (pages/blocks/app-view). `app` and the first `connect` hold
 * for the frame's life, so a change in either is a new frame.
 */
export function useBridgedFrame(
  app: Pick<ShellApp, "origin" | "version">,
  connect: (send: Bridge["send"]) => Wired,
) {
  const [phase, setPhase] = useState<"waiting" | "open" | "silent" | "blocked">(
    "waiting",
  );
  const [wire] = useState(() => connect);
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<Bridge>(undefined);

  // Before the frame's first script can run.
  useLayoutEffect(() => {
    const { onDocument, ...wired } = wire((event, value) => {
      bridge.current?.send(event, value);
    });
    const opened = openBridge({
      ...wired,
      view: () => frame.current?.contentWindow,
      origin: app.origin,
      onOpen: () => {
        onDocument?.();
        setPhase("open");
      },
      onClose: () => {
        onDocument?.();
        setPhase("waiting");
      },
    });
    bridge.current = opened;
    return () => {
      bridge.current = undefined;
      opened.close();
    };
  }, [app, wire]);

  useEffect(
    () =>
      onSigningOut(() => {
        bridge.current?.send("ended", true);
      }),
    [],
  );

  useEffect(() => {
    if (phase !== "waiting") return;
    const timer = setTimeout(() => {
      setPhase("silent");
    }, SILENT_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [phase]);

  // The policy came with the document, so an app the person was given since is
  // blocked until the document is loaded again.
  useLayoutEffect(() => {
    const blocked = (event: SecurityPolicyViolationEvent) => {
      if (framesBlocked(event, app.origin) && !reloadOnce(app))
        setPhase("blocked");
    };
    document.addEventListener("securitypolicyviolation", blocked);
    return () => {
      document.removeEventListener("securitypolicyviolation", blocked);
    };
  }, [app]);

  const theme = useShownTheme();
  useEffect(() => {
    bridge.current?.send("theme", theme);
  }, [theme]);

  return { frame, bridge, phase };
}

/** The frame itself (D11), the same wherever an app is drawn. */
export function BridgedIframe({
  channel: { frame, bridge, phase },
  label,
  src,
}: {
  channel: ReturnType<typeof useBridgedFrame>;
  label: string;
  src: string;
}) {
  return (
    <iframe
      ref={frame}
      className="app-frame"
      title={label}
      sandbox={SANDBOX}
      allow="clipboard-write"
      referrerPolicy="strict-origin"
      data-silent={phase === "silent" || phase === "blocked" ? "" : undefined}
      src={src}
      onLoad={() => {
        bridge.current?.loaded();
      }}
    />
  );
}

/**
 * One opening of an app: its frame, its port and its visit. Whoever draws it
 * gives it a key of the person, the declaration and the attempt, so a change
 * in any of them is a new frame and never a new `src` in the old one.
 */
export function AppFrame({
  app: declared,
  person,
  address,
  onRetry,
  ...events
}: {
  app: ShellApp;
  person: string;
  /** The path and query inside the app, already judged (address.ts). */
  address: string;
  onRetry: () => void;
} & FrameEvents) {
  // What this opening was given: a new menu that says the same is no new app.
  const [app] = useState(declared);
  // The address the frame opened at. Later ones go over the port.
  const [src] = useState(() => app.origin + address);
  /** The address the app is at, as it or the shell last said. */
  const known = useRef(address);
  const latest = useRef({ address, events });
  useLayoutEffect(() => {
    latest.current = { address, events };
  });

  // The one card of a metric's name, and what the port is told as it closes.
  const [named, setNamed] = useState<(AppName & { opening: number }) | null>(
    null,
  );
  const card = useRef<{
    state?: AppName["state"];
    openings: number;
    closed?: (back: boolean) => void;
  }>({ openings: 0 }).current;
  const view = useRef<HTMLIFrameElement | null>(null);
  // Nothing of ours is drawn over a dialog or a panel the person has to answer.
  const uncovered = useCallback(
    () =>
      !latest.current.events.covered() &&
      ![...document.querySelectorAll("dialog[open]")].some(
        (each) => !each.contains(view.current),
      ),
    [],
  );
  const showName = useCallback(
    (shown: AppName | null) => {
      // A card the person pressed for is not replaced by a pointer passing by.
      if (shown?.state === "pointed" && card.state === "kept") return false;
      const next =
        shown !== null && document.visibilityState !== "hidden" && uncovered()
          ? { ...shown, opening: (card.openings += 1) }
          : null;
      card.state = next?.state;
      setNamed(next);
      return shown === null || next !== null;
    },
    [card, uncovered],
  );
  const closeName = useCallback(
    (back = false) => {
      // Focusing the frame below takes the focus from the card, which asks to
      // close it again: only the first says whether the focus goes back.
      if (card.state === undefined) return;
      card.state = undefined;
      setNamed(null);
      // The frame first: the app's element cannot take the focus without it.
      if (back) view.current?.focus({ preventScroll: true });
      card.closed?.(back);
    },
    [card],
  );

  const channel = useBridgedFrame(app, (send) => {
    card.closed = (back) => {
      send("nameclosed", { back });
    };
    let held: readonly string[] = app.permissions;
    const tell = () => latest.current.events;
    // Paused or gone: nothing more is answered, the frame goes and the menu is
    // read again, which says why.
    const gate = appGate(app.name, answeredFor(person), (why) => {
      // Said over the port before it closes, for what the app keeps by itself.
      showName(null);
      send("ended", true);
      channel.bridge.current?.close();
      tell().onStopped(why);
    });
    return {
      // Another document: what the one before it said of itself is gone.
      onDocument: () => {
        showName(null);
        tell().onTitle("");
        tell().onUnsaved(false);
      },
      hello: () => {
        known.current = latest.current.address;
        return {
          theme: shownTheme(),
          language: document.documentElement.lang,
          path: known.current,
          permissions: held,
          labels: app.labels,
        };
      },
      calls: appCalls({
        app,
        person,
        gate,
        permissions: () => held,
        arrived: pastArrival(),
        onOpen: (page) => {
          tell().onOpen(page);
        },
        onOpenApp: (address) => {
          tell().onOpenApp(address);
        },
        onTitle: (title) => {
          tell().onTitle(title);
        },
        onPath: (next) => {
          known.current = next;
          tell().onPath(next);
        },
        onUnsaved: (unsaved) => {
          tell().onUnsaved(unsaved);
        },
        onNotice: (text) => {
          tell().onNotice(text);
        },
        confirm: (save, signal) => tell().confirm(save, signal),
        onSent: (sent) => {
          tell().onSent(sent);
        },
        onRefused: (label, message) => {
          tell().onRefused(label, message);
        },
        onMissing: (label, message) => {
          tell().onMissing(label, message);
        },
        mayInterrupt: () =>
          document.activeElement === channel.frame.current && !tell().covered(),
        brand: tell().brand,
        frameSize: () => {
          const at = view.current?.getBoundingClientRect();
          return at !== undefined && at.width > 0 && at.height > 0
            ? at
            : undefined;
        },
        onName: showName,
        token: tokenCall({
          name: app.name,
          person,
          origin: app.origin,
          visit: crypto.randomUUID(),
          onPermissions: (now) => {
            tell().onToken();
            if (
              now.length === held.length &&
              now.every((name) => held.includes(name))
            )
              return;
            held = now;
            send("permissions", now);
            tell().onPermissions();
          },
          onFailure: (failure) => {
            if (failure === "changed") tell().onFailure(failure);
            else gate.stop(failure);
          },
        }),
      }),
    };
  });
  const { bridge, phase } = channel;
  useLayoutEffect(() => {
    view.current = channel.frame.current;
  });

  // The person moved with the shell; where the app moved itself, it knows.
  useEffect(() => {
    if (known.current === address) return;
    known.current = address;
    bridge.current?.send("path", address);
  }, [address, bridge]);

  return (
    <>
      <BridgedIframe channel={channel} label={app.label} src={src} />
      {named !== null && (
        <AppNameCard
          key={named.opening}
          shown={named}
          frame={channel.frame}
          close={closeName}
          allowed={uncovered}
        />
      )}
      {phase === "waiting" && (
        <Later>
          <div className="app-cover">
            <Loading what={app.label} />
          </div>
        </Later>
      )}
      {phase === "silent" && (
        <div className="app-cover">
          <NotAnswering label={app.label} onRetry={onRetry} />
        </div>
      )}
      {phase === "blocked" && (
        <div className="app-cover">
          <Blocked label={app.label} />
        </div>
      )}
    </>
  );
}
