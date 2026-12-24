/*
 * What a view on a page may ask of the shell: less than the app's own screen
 * (apps/calls.ts). It gets a token for that one view, its own permission, a
 * height, a notice and the listed links. No read, no records and no action.
 */
import { bucket, CallRefused, type Call } from "../../../apps/bridge";
import { appCalls, plainText } from "../../../apps/calls";
import type { Gate } from "../../../apps/gate";
import { tokenCall } from "../../../apps/token";
import { forbidden } from "../../../reports/host";
import type { LiveView } from "./data";

/** The heights a view may ask for. */
export const MIN_HEIGHT = 60;
export const MAX_HEIGHT = 800;

/** How long a browser counts a press as still standing. */
const PRESS_MS = 5_000;
/** When this document itself was last pressed: a press inside a frame never arrives here. */
let pressed = -Infinity;
const heardPress = (event: Event) => {
  // Moving to the view with the keyboard is no press to act on.
  if (event instanceof KeyboardEvent && ["Tab", "Shift"].includes(event.key))
    return;
  // A finger or a pen counts when it lifts: one that scrolls never does.
  if (
    event.type === "pointerdown" &&
    (event as PointerEvent).pointerType !== "mouse"
  )
    return;
  pressed = performance.now();
};
for (const type of ["pointerdown", "pointerup", "keydown"])
  document.addEventListener(type, heardPress, true);

/** The refusal of every other call. */
export const notInView = (call: string) =>
  new CallRefused(
    "not_available",
    `A view on a page has no ${plainText(call, 40)}. Open the app for it.`,
  );

export function viewCalls({
  view,
  person,
  focused,
  arrived,
  onOpen,
  onOpenApp,
  onNotice,
  onHeight,
  onStale,
  gate,
}: {
  view: LiveView;
  /** The id of the person on the screen. */
  person: string;
  /** Whether the person's focus is in this view's frame. */
  focused: () => boolean;
  /** Whether the click that brought the person here has lapsed. */
  arrived: () => boolean;
  onOpen: (page: string) => void;
  onOpenApp: (address: string) => void;
  onNotice: (text: string) => void;
  onHeight: (height: number) => void;
  /** The api no longer signs what the page's answer says. */
  onStale: () => void;
  /** Stops the view once its app is paused or gone. */
  gate: Gate;
}): Readonly<Record<string, Call>> {
  const signed = tokenCall({
    name: view.app,
    person,
    origin: view.origin,
    visit: crypto.randomUUID(),
    part: view.view,
    // The view is told of its own permission alone, and that does not change.
    onPermissions: () => undefined,
    onFailure: (failure) => {
      if (failure === "changed") onStale();
      else gate.stop(failure);
    },
  });
  const { open, notice, token } = appCalls({
    app: {
      name: view.app,
      label: view.label,
      labels: {},
      pages: [...(view.links ?? [])],
      app_links: view.app_links,
      reads: [],
      metrics: [],
      records: [],
      actions: [],
    },
    person,
    gate,
    permissions: () => [view.permission],
    arrived,
    onOpen,
    onOpenApp,
    onNotice,
    // A view has no title, address or unsaved mark of its own on a page.
    onTitle: () => undefined,
    onPath: () => undefined,
    onUnsaved: () => undefined,
    token: async (args, signal) => {
      const answer = await signed(args, signal);
      return {
        ...answer,
        permissions: answer.permissions.filter(
          (name) => name === view.permission,
        ),
      };
    },
  });
  // A few at once as the view draws, then seldom: what stands below it moves.
  const mayResize = bucket(5, 0.1);
  const nothing: Call = () => undefined;
  return {
    // A press anywhere lets a browser's own check pass, ours included, so a
    // view opens a page only with the focus in it and no late press of ours.
    ...(open && {
      open: (args: unknown, signal: AbortSignal) => {
        if (!focused() || performance.now() - pressed < PRESS_MS)
          throw forbidden("A view opens a page on a press inside the view.");
        return open(args, signal);
      },
    }),
    ...(notice && { notice }),
    ...(token && { token }),
    can(name) {
      if (typeof name !== "string") throw forbidden("Pass a permission's name");
      return name === view.permission;
    },
    height(value) {
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < MIN_HEIGHT ||
        value > MAX_HEIGHT
      )
        throw forbidden(
          `Pass a whole number from ${String(MIN_HEIGHT)} to ${String(MAX_HEIGHT)}`,
        );
      if (!mayResize())
        throw new CallRefused(
          "too_many_calls",
          "The height changes too often. Send it once the view has drawn.",
        );
      onHeight(value);
    },
    title: nothing,
    path: nothing,
    unsaved: nothing,
  };
}
