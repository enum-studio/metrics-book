import { Plus, Search, type LucideIcon } from "lucide-react";
import { useContext, useState } from "react";
import { PreviewIdentity } from "../../preview-context";
import { usePrintMode } from "../../print-mode";
import { usePageViewer, type SignedInPageViewer } from "../../viewer";
import { useSendWatch } from "../table/send-watch";
import { ActionDrawer } from "./action-drawer";
import type { Action } from "./data";

/** A button over a block, and as a row of its menu on a phone. */
export type BlockAction = {
  name: string;
  label: string;
  icon: LucideIcon;
  /** The one of its place that is filled. */
  primary: boolean;
  start: () => void;
};

/** An action's label as a button has room for it: about 28 characters. */
export const ACTION_WORDS = "min-w-0 max-w-[24ch] truncate";

export function StartButton({
  action: { label, icon: Icon, primary, start },
  icons = false,
}: {
  action: BlockAction;
  /** Where a phone may leave the button no room for words. */
  icons?: boolean;
}) {
  return (
    <button
      type="button"
      data-start-action=""
      data-screen-only=""
      className={`mb-button min-w-0 max-w-full shrink ${primary ? "primary" : ""}`}
      aria-haspopup="dialog"
      onClick={start}
    >
      {icons && (
        <Icon size={16} aria-hidden="true" className="button-icon hidden" />
      )}
      <span
        className={`${icons ? "button-words " : ""}${ACTION_WORDS}`}
        title={label}
      >
        {label}
      </span>
    </button>
  );
}

/**
 * The actions of one place that start from nothing: `names` as the page's file
 * lists them, of `actions`, which holds only what this person may run. One that
 * starts on a row stands on its row instead. The first that is no lookup is the
 * filled one: a lookup changes nothing, so it is outlined wherever it stands.
 * `panel` stands outside what the place draws anew, so a table that reads again
 * never closes a form somebody is filling in.
 */
export function useStartActions({
  names,
  actions,
  scope = "",
}: {
  names: unknown;
  actions: readonly Action[] | undefined;
  /** What the open panel belongs to, such as the page's path. */
  scope?: string;
}) {
  const viewer = usePageViewer(true);
  const print = usePrintMode();
  const preview = useContext(PreviewIdentity);
  const sends = useSendWatch();
  const [open, setOpen] = useState<{
    action: Action;
    viewer: SignedInPageViewer;
    scope: string;
  }>();
  // It ends with its place: coming Back there opens no half filled form.
  if (open !== undefined && open.scope !== scope) setOpen(undefined);
  const signedIn = viewer == null || viewer === "anonymous" ? null : viewer;
  const offered =
    signedIn === null || print !== null || preview !== undefined
      ? []
      : (Array.isArray(names) ? names : []).flatMap(
          (name) =>
            actions?.find(
              (each) => each.name === name && each.starts_from === "nothing",
            ) ?? [],
        );
  const filled = offered.find(({ does }) => does !== "read");
  const starts: BlockAction[] =
    signedIn === null
      ? []
      : offered.map((action) => ({
          name: action.name,
          label: action.label,
          icon: action.does === "read" ? Search : Plus,
          primary: action === filled,
          start: () => {
            setOpen({ action, viewer: signedIn, scope });
          },
        }));
  const panel = (
    <>
      {open !== undefined && open.viewer === viewer && open.scope === scope && (
        <ActionDrawer
          viewer={open.viewer}
          action={open.action}
          entityKey={null}
          onSent={sends.watch}
          close={() => {
            setOpen(undefined);
          }}
        />
      )}
      {sends.watched}
    </>
  );
  return { starts, panel };
}
