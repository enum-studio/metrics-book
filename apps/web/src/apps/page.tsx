import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  Link,
  useBlocker,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { meQuery } from "../api/account";
import { brandQuery } from "../shell/brand";
import { usePersonOnScreen } from "../api/account-reference";
import { ownerOf } from "../api/kept-answers";
import { onReader } from "../api/reader";
import { refreshMenu } from "../api/stale-menu";
import {
  ActionSendStatus,
  actionSendQuery,
  sendState,
} from "../pages/blocks/table/action-send";
import {
  ContinueDialog,
  SendFooter,
} from "../pages/blocks/table/action-continue";
import { useSendWatch } from "../pages/blocks/table/send-watch";
import { shellQuery } from "../pages/data";
import { RowName } from "../pages/blocks/records/row-name";
import { useActionConfirm } from "../reports/action-confirm";
import { announce } from "../shell/command-menu";
import { fullMoment, momentWords } from "../shell/dates";
import { Sheet } from "../shell/shell";
import { SideSheet } from "../shell/side-sheet";
import { ErrorState, Loading } from "../shell/states";
import { viewingQuery } from "../shell/viewing";
import {
  drawableOrigin,
  localOrigin,
  openedApp,
  shellAddress,
} from "./address";
import type { AppSend } from "./calls";
import type { ShellApp } from "./contract";
import { AppFrame, Closed, Later, Unconfirmed } from "./frame";
import { holdStopped, useHeldStop } from "./gate";
import { showAppTitle } from "./title";
import "../pages/fill-page.css";
import "./apps.css";

/** How long an answer to "does this browser view as someone?" counts. */
const VIEWING_FRESH_MS = 5_000;

/** Whom and what the screen shows, asked again. */
const askAgain = (client: QueryClient) =>
  Promise.all([
    client.invalidateQueries({ queryKey: meQuery.queryKey }),
    client.invalidateQueries({ queryKey: viewingQuery.queryKey }),
    refreshMenu(client),
  ]);

/**
 * The app and path of the address as it is written. The router's own params
 * are decoded and its search is parsed, which would hide what D11 refuses and
 * turn `size=1.0` into `size=1`. While another screen loads, the address is
 * already that screen's and this one keeps its own.
 */
function useOpened() {
  const { history } = useRouter();
  const written = useSyncExternalStore(
    history.subscribe,
    () => history.location.pathname + history.location.search,
  );
  const [kept, setKept] = useState(written);
  if (kept !== written && openedApp(written) !== undefined) setKept(written);
  return openedApp(kept);
}

/** How often a paused app's place asks whether it was resumed. */
const PAUSED_ASK_MS = 60_000;

/**
 * Where a paused app would stand. Nothing tells a tab of a pause that ended, so
 * the menu is read again when this shows and each minute while it stands.
 */
function Paused({
  label,
  by,
  at,
  wasOpen,
}: {
  label: string;
  by: string;
  at: string;
  /** The app stood here when it was paused, and its frame went with it. */
  wasOpen: boolean;
}) {
  useQuery({
    ...shellQuery,
    refetchOnMount: "always",
    refetchInterval: PAUSED_ASK_MS,
  });
  return (
    <Sheet wide>
      <div className="app-paused">
        <h1 className="page-title">{label} is paused</h1>
        <p>
          {by} paused it{" "}
          <time dateTime={at} title={fullMoment(at)}>
            {momentWords(at)}
          </time>
          . You can open it again when it is resumed.
        </p>
        {wasOpen && (
          // The app's page could still send to its own server, so it is not left.
          <p role="alert">
            You had it open. What you had not saved in it is lost.
          </p>
        )}
      </div>
    </Sheet>
  );
}

export default function AppPage() {
  const opened = useOpened();
  const client = useQueryClient();
  const me = useQuery(meQuery);
  const shell = useQuery(shellQuery);
  const [since] = useState(() => Date.now() - VIEWING_FRESH_MS);
  const viewing = useQuery({
    ...viewingQuery,
    // Another tab may have started a view since this one last asked.
    staleTime: VIEWING_FRESH_MS,
    enabled: me.data !== undefined && me.data.kind !== "anonymous",
  });

  // Every answer says whom it was read for. Another person's means this browser
  // has changed hands, so the frame goes before the menu has been read again.
  const [reader, setReader] = useState<string>();
  /** The app that last stood open here, and for whom. */
  const [stood, setStood] = useState<string>();
  const owner = me.data && ownerOf(me.data);
  useEffect(() => {
    let last = owner;
    return onReader((now) => {
      if (now === last) return;
      last = now;
      setReader(now);
      if (now !== owner) void askAgain(client);
    });
  }, [owner, client]);

  if (opened === undefined || opened.address === null)
    return (
      <Message title="Page not found">
        This address does not lead to a page of an app. Check it for a typo.
      </Message>
    );
  const account = me.data;
  const failed = [me, shell].find(
    ({ data, error }) => data === undefined && error !== null,
  );
  if (failed !== undefined)
    return (
      <Sheet>
        <ErrorState error={failed.error} />
      </Sheet>
    );
  if (account === undefined || shell.data === undefined) return <Wait />;
  if (account.kind === "person") {
    if (reader !== undefined && !reader.startsWith(`person:${account.id}:`))
      return <Wait />;
    if (viewing.data != null)
      return (
        <Message title="Apps stay closed while you impersonate someone">
          An app would show that person's own work. Exit impersonation to open
          it as yourself.
        </Message>
      );
    if (viewing.data === undefined || viewing.dataUpdatedAt < since)
      return viewing.error === null || viewing.isFetching ? (
        <Wait />
      ) : (
        <Sheet>
          <ErrorState
            error={viewing.error}
            retry={() => {
              void viewing.refetch();
            }}
          />
        </Sheet>
      );
  }
  // A visitor of an open demo opens an app only where the menu says as a guest.
  const app = shell.data.apps?.find(
    ({ name, guest }) =>
      name === opened.name && (account.kind === "person" || guest === true),
  );
  if (app === undefined)
    return (
      // The same words for an app that does not exist, so nobody learns which do.
      <Message title="You can't open this app">
        There is no app at this address, or you do not have access to it. To get
        in, ask the people who run Metrics Book here for access to the app{" "}
        <code>{opened.name}</code>.
      </Message>
    );
  const here = `${account.id}\n${app.name}`;
  // No frame, so nothing of the app loads and no token is asked for.
  if (app.paused !== undefined)
    return (
      <Paused label={app.label} {...app.paused} wasOpen={stood === here} />
    );
  if (!drawableOrigin(app.origin, window.location))
    return (
      <Message title={`${app.label} can't be opened safely`}>
        The app's address must be https, on another host name than this page.
        Ask the people who run Metrics Book here to change its{" "}
        <code>origin</code>.
      </Message>
    );
  if (stood !== here) setStood(here);
  return (
    <OpenApp
      key={here}
      app={app}
      person={account.id}
      address={opened.address}
    />
  );
}

/** One person in one app, across its screens and its frames. */
function OpenApp({
  app,
  person,
  address,
}: {
  app: ShellApp;
  person: string;
  address: string;
}) {
  const client = useQueryClient();
  const router = useRouter();
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [unsaved, setUnsaved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<"shown" | "asking" | "refused">("shown");
  const declared = `${app.version}\n${app.origin}`;
  // The dialog and what it started live here, so a new frame drops neither.
  // An app's page is not reviewed in this project's git, so each action asks.
  const { confirm, dialog } = useActionConfirm(
    app.actions.map((action) => ({ ...action, confirm: true })),
    app.label,
    `${app.guest === true ? "anonymous" : "person"}:${person}`,
  );
  const { watch, watched } = useSendWatch();
  const [sent, setSent] = useState<AppSend>();
  const [refused, setRefused] = useState<Refused>();

  // Another declaration, or other permissions: the frame is thrown away and
  // loaded again (its key), and the person is told, with what it cost them.
  const [drawn, setDrawn] = useState<{ as: string; lost?: boolean }>({
    as: declared,
  });
  if (drawn.as !== declared) {
    setDrawn({ as: declared, lost: unsaved });
    setTitle("");
    setUnsaved(false);
    setState("shown");
  }
  useEffect(() => {
    if (drawn.lost === undefined) return;
    announce(
      `${app.label} has a new version, or your access to it changed. It was loaded again${drawn.lost ? ", without the changes you had not saved" : ""}.`,
    );
  }, [drawn, app.label]);

  useEffect(() => {
    showAppTitle(title);
    return () => {
      showAppTitle("");
    };
  }, [title]);

  // The declaration the api last refused a token for, with none given since.
  const refusedFor = useRef<string>(undefined);
  const askedFor = useRef<string>(undefined);
  const retry = () => {
    refusedFor.current = undefined;
    setTitle("");
    setUnsaved(false);
    setAttempt((before) => before + 1);
    setState("shown");
  };
  // What the api or the menu said of the app, while the menu is not read since.
  const held = useHeldStop(client, app.name);
  const readAgain = (then: "shown" | "refused") => {
    setState("asking");
    // A new frame, also where the menu comes before "asking" is drawn.
    setAttempt((before) => before + 1);
    void askAgain(client).then(() => {
      setState((now) => (now === "asking" ? then : now));
    });
  };

  return (
    <Sheet wide>
      <div className="fill-page">
        <div className="fill-bar app-bar">
          <div className="fill-title">
            <h1 className="page-title app-title">
              <span className="app-name" title={app.label}>
                {app.label}
              </span>
              {title !== "" && (
                <>
                  <span className="app-slash"> / </span>
                  <bdi className="app-own" title={title}>
                    {title}
                  </bdi>
                </>
              )}
            </h1>
          </div>
        </div>
        <div className="app-stage">
          {state === "asking" ? (
            <div className="app-cover">
              <Later>
                <Loading what={app.label} />
              </Later>
            </div>
          ) : held !== undefined ? (
            <div className="app-cover">
              <Closed
                label={app.label}
                why={held.why}
                onRetry={() => {
                  refusedFor.current = undefined;
                  readAgain("shown");
                }}
              />
            </div>
          ) : state === "shown" ? (
            <AppFrame
              key={`${declared}\n${String(attempt)}`}
              app={app}
              person={person}
              address={address}
              onRetry={retry}
              onTitle={setTitle}
              onUnsaved={setUnsaved}
              onNotice={(text) => {
                announce(`${app.label}: ${text}`);
              }}
              confirm={confirm}
              onSent={(send) => {
                // The app's own page tells a guest: they have no list of sends, and
                // two that ask for one answer use up what the demo lets them ask.
                if (app.guest === true) return;
                watch(send.id);
                setSent(send);
              }}
              onRefused={(label, message) => {
                setRefused({ label, message });
              }}
              onMissing={(label, message) => {
                // An api refusal not drawn yet is never written over.
                setRefused((standing) => standing ?? { label, message });
              }}
              brand={() => client.query({ ...brandQuery, staleTime: "static" })}
              covered={() =>
                refused !== undefined || sent !== undefined || dialog !== null
              }
              onPath={(next) => {
                const { location } = router.history;
                const written = location.pathname + location.search;
                const href = shellAddress(app.name, next);
                // Where the person has already left, the app moves nothing.
                if (openedApp(written)?.name !== app.name || written === href)
                  return;
                // In place of the entry the shell has: the frame's own move
                // already made one, so Back goes one step at a time.
                router.shouldViewTransition = false;
                router.history.replace(href, undefined, {
                  ignoreBlocker: true,
                });
              }}
              onOpen={(page) => {
                void navigate({ to: "/pages/$", params: { _splat: page } });
              }}
              onOpenApp={(address) => {
                router.history.push(address);
              }}
              onToken={() => {
                refusedFor.current = undefined;
              }}
              onPermissions={() => {
                if (askedFor.current === declared) return;
                askedFor.current = declared;
                void refreshMenu(client);
              }}
              onFailure={() => {
                setTitle("");
                // The same answer to a fresh menu: asking again would not end.
                if (refusedFor.current === declared) {
                  setUnsaved(false);
                  setState("refused");
                  return;
                }
                refusedFor.current = declared;
                readAgain("shown");
              }}
              onStopped={(why) => {
                holdStopped(client, app.name, why);
                setTitle("");
                // The frame is gone, so there is nothing left to save.
                setUnsaved(false);
                // Said twice of one declaration ends as a token refused twice.
                const again = refusedFor.current === declared;
                refusedFor.current = declared;
                readAgain(again ? "refused" : "shown");
              }}
            />
          ) : (
            <div className="app-cover">
              <Unconfirmed label={app.label} onRetry={retry} />
            </div>
          )}
        </div>
      </div>
      {dialog}
      {watched}
      {refused && (
        <RefusedPanel
          refused={refused}
          close={() => {
            setRefused(undefined);
          }}
        />
      )}
      {sent && (
        <SentPanel
          key={sent.id}
          app={app}
          sent={sent}
          close={() => {
            setSent(undefined);
          }}
          follow={(id) => {
            watch(id);
            setSent({ ...sent, id });
          }}
        />
      )}
      <LeaveGuard
        app={app}
        unsaved={unsaved}
        onLeave={() => {
          setUnsaved(false);
        }}
      />
    </Sheet>
  );
}

type Refused = { label: string; message: string };

/**
 * What was refused, in words the app did not write: the api's own on an action,
 * which the app is not told, or the permission the app's server said the person
 * lacks, as its file words it.
 */
function RefusedPanel({
  refused: { label, message },
  close,
}: {
  refused: Refused;
  close: () => void;
}) {
  return (
    <SideSheet
      label={label}
      heading={
        <h2 className="text-heading font-semibold break-words text-ink">
          {label}
        </h2>
      }
      opener={null}
      onClose={close}
      width="sm:max-w-md"
      footer={
        <button type="button" className="mb-button w-full" onClick={close}>
          Close
        </button>
      }
    >
      <p role="alert" className="break-words text-ink">
        <bdi>{message}</bdi>
      </p>
    </SideSheet>
  );
}

/**
 * What came of the send the person just confirmed. Where it can be continued they do so
 * here: the app's page is told of none of that.
 */
function SentPanel({
  app,
  sent: { id, label, key, name },
  close,
  follow,
}: {
  app: Pick<ShellApp, "name" | "label" | "origin">;
  sent: AppSend;
  close: () => void;
  /** Shows the send that goes on from this one in its place. */
  follow: (sendId: string) => void;
}) {
  const [continuing, setContinuing] = useState(false);
  const send = useQuery(actionSendQuery(id, usePersonOnScreen()));
  const state = sendState(send.data, false);
  // The server sends to public https addresses alone, so one to an app on this
  // machine waits for its developer. Only a development stack has such an app.
  const waitsHere = localOrigin(app.origin) && state === "waiting";
  return (
    <SideSheet
      label={label}
      heading={
        <h2 className="pl-1 text-heading font-semibold break-words text-ink">
          {label}
        </h2>
      }
      opener={null}
      onClose={close}
      width="sm:max-w-md"
      footer={
        <SendFooter
          send={send.data}
          goOn={() => {
            setContinuing(true);
          }}
          close={close}
        />
      }
    >
      <ActionSendStatus
        sendId={id}
        confirms
        openNext={follow}
        rows={
          key === null
            ? []
            : [["For", <RowName key="for" name={name} entityKey={key} />]]
        }
      />
      {waitsHere && (
        <p className="mt-5 break-words text-ink-secondary">
          {app.label} runs on this computer, where the server does not send. It
          waits to be delivered from this computer, for ten minutes at most.
          After that it ends, and nothing was sent.
        </p>
      )}
      {continuing && (
        <ContinueDialog
          sendId={id}
          label={label}
          about={key === null ? null : { key, name: name?.text }}
          close={() => {
            setContinuing(false);
          }}
          onSent={follow}
        />
      )}
    </SideSheet>
  );
}

/**
 * Asks before the person leaves changes the app says are not saved. Its own
 * screens share one frame, so a move between them loses nothing.
 */
function LeaveGuard({
  app: { name, label },
  unsaved,
  onLeave,
}: {
  app: Pick<ShellApp, "name" | "label">;
  unsaved: boolean;
  onLeave: () => void;
}) {
  const blocked = useBlocker({
    shouldBlockFn: ({ next }) => {
      const to = openedApp(next.pathname);
      return to?.name !== name || to.address === null;
    },
    enableBeforeUnload: true,
    disabled: !unsaved,
    withResolver: true,
  });
  if (blocked.status !== "blocked") return null;
  return (
    <SideSheet
      dialog
      label="Leave without saving?"
      heading={
        <span className="font-medium text-ink">Leave without saving?</span>
      }
      opener={null}
      onClose={blocked.reset}
      footer={
        <>
          <button
            type="button"
            className="mb-button"
            onClick={() => {
              onLeave();
              blocked.proceed();
            }}
          >
            Leave
          </button>
          <button
            type="button"
            className="mb-button primary"
            data-first
            onClick={blocked.reset}
          >
            Stay
          </button>
        </>
      }
    >
      <p className="text-ink-secondary">
        {label} has changes that are not saved. If you leave now, they are gone.
      </p>
    </SideSheet>
  );
}

const Wait = () => (
  <Sheet>
    <Later>
      <Loading what="the app" />
    </Later>
  </Sheet>
);

function Message({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Sheet>
      <h1 className="page-title">{title}</h1>
      <p className="page-note">{children}</p>
      <Link to="/" className="mb-button mt-4">
        Go to home
      </Link>
    </Sheet>
  );
}
