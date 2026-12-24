import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { ExplainedAt } from "../shell/explained";
import type { AppName } from "./metric-words";

/**
 * The card a drawn block's name has (`ExplainedAt`), over an app's frame. It
 * goes when the page scrolls, when the frame or the tab is out of sight and
 * when a dialog or a panel of ours opens. One card: a new opening is a new one,
 * so its link is held again for a moment.
 */
export function AppNameCard({
  shown,
  frame,
  close,
  allowed,
}: {
  shown: AppName;
  frame: RefObject<HTMLIFrameElement | null>;
  /** True gives the focus back to the app's own element. */
  close: (back?: boolean) => void;
  /** False while something of ours stands over the frame. */
  allowed: () => boolean;
}) {
  const [where] = useState(
    () => () =>
      frame.current?.isConnected ? frame.current.getBoundingClientRect() : null,
  );
  // Looked at on each drawing: a panel that opens draws the app's screen again.
  useLayoutEffect(() => {
    if (!allowed()) close();
  });
  useEffect(() => {
    const scrolled = ({ target }: Event) => {
      if (target instanceof Element && target.closest(".hint-panel")) return;
      close();
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") close();
    };
    const dialogs = new MutationObserver(() => {
      if (!allowed()) close();
    });
    dialogs.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    const seen = new IntersectionObserver((entries) => {
      if (entries.some((entry) => !entry.isIntersecting)) close();
    });
    if (frame.current !== null) seen.observe(frame.current);
    window.addEventListener("scroll", scrolled, true);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      dialogs.disconnect();
      seen.disconnect();
      window.removeEventListener("scroll", scrolled, true);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [frame, close, allowed]);
  return (
    <ExplainedAt
      meaning={shown.meaning}
      box={shown.box}
      state={shown.state}
      where={where}
      close={close}
      host={frame.current?.closest("dialog[open]") ?? document.body}
      allowed={allowed}
    />
  );
}
