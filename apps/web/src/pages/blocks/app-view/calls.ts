/*
 * What a view on a page may ask of the shell: less than the app's own screen
 * (apps/calls.ts). It gets a token for that one view, its own permission, a
 * height, a notice and the listed links. No read, no records and no action.
 */
import { bucket, CallRefused, type Call } from "../../../apps/bridge";
import { appCalls, plainText } from "../../../apps/calls";
import { tokenCall } from "../../../apps/token";
import { forbidden } from "../../../reports/host";
import type { LiveView } from "./data";

/** The heights a view may ask for. */
export const MIN_HEIGHT = 60;
export const MAX_HEIGHT = 800;

/** The refusal of every other call. */
export const notInView = (call: string) =>
  new CallRefused(
    "not_available",
    `A view on a page has no ${plainText(call, 40)}. Open the app for it.`,
  );

export function viewCalls({
  view,
  person,
  arrived,
  onOpen,
  onNotice,
  onHeight,
  onStale,
}: {
  view: LiveView;
  /** The id of the person on the screen. */
  person: string;
  /** Whether the click that brought the person here has lapsed. */
  arrived: () => boolean;
  onOpen: (page: string) => void;
  onNotice: (text: string) => void;
  onHeight: (height: number) => void;
  /** The api no longer signs what the page's answer says. */
  onStale: () => void;
}): Readonly<Record<string, Call>> {
  const signed = tokenCall({
    name: view.app,
    person,
    origin: view.origin,
    visit: crypto.randomUUID(),
    part: view.view,
    // The view is told of its own permission alone, and that does not change.
    onPermissions: () => undefined,
    onFailure: onStale,
  });
  const { open, notice, token } = appCalls({
    app: {
      name: view.app,
      labels: {},
      pages: [...(view.links ?? [])],
      reads: [],
      records: [],
    },
    person,
    permissions: () => [view.permission],
    arrived,
    onOpen,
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
  const mayResize = bucket(10, 2);
  const nothing: Call = () => undefined;
  return {
    ...(open && { open }),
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
