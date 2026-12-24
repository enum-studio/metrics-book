import { Plus, Search } from "lucide-react";
import { useContext, useState } from "react";
import { PreviewIdentity } from "../../preview-context";
import { usePrintMode } from "../../print-mode";
import { usePageViewer, type SignedInPageViewer } from "../../viewer";
import { useSendWatch } from "../table/send-watch";
import { ActionDrawer } from "./action-drawer";
import type { Action } from "./data";

/**
 * The actions of one place that start from nothing: `names` as the page's file
 * lists them, of `actions`, which holds only what this person may run. One that
 * starts on a row stands on its row instead. `buttons` go where the place puts
 * them, the first one filled. `panel` stands outside what the place draws anew,
 * so a table that reads again never closes a form somebody is filling in.
 */
export function useStartActions({
  names,
  actions,
  scope = "",
  icons = false,
}: {
  names: unknown;
  actions: readonly Action[] | undefined;
  /** What the open panel belongs to, such as the page's path. */
  scope?: string;
  /** Where a phone may leave the buttons no room for words. */
  icons?: boolean;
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
  const buttons =
    signedIn === null || offered.length === 0
      ? null
      : offered.map((action, at) => {
          const Icon = action.does === "read" ? Search : Plus;
          return (
            <button
              key={action.name}
              type="button"
              data-start-action=""
              data-screen-only=""
              className={`mb-button max-w-72 ${at === 0 ? "primary" : ""}`}
              aria-haspopup="dialog"
              onClick={() => {
                setOpen({ action, viewer: signedIn, scope });
              }}
            >
              {icons && (
                <Icon
                  size={16}
                  aria-hidden="true"
                  className="button-icon hidden"
                />
              )}
              <span
                className={icons ? "button-words truncate" : "min-w-0 truncate"}
                title={action.label}
              >
                {action.label}
              </span>
            </button>
          );
        });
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
  return { buttons, panel };
}
