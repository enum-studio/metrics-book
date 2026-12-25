import { useEffect, useState, type RefObject } from "react";
import { ExplainedAt } from "../shell/explained";
import type { AppName } from "./metric-words";

/**
 * The card a drawn block's name has (`ExplainedAt`), over an app's frame. It
 * goes when the page scrolls, when the frame moves or changes its size, when the
 * frame or the tab is out of sight and when a dialog or a panel of ours opens. A
 * pointed card is not drawn over an open hint of ours. One card: a new opening is a new one,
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
  useEffect(() => {
    const stood = frame.current?.getBoundingClientRect();
    const moved = () => {
      const now = frame.current?.getBoundingClientRect();
      return (
        now?.left !== stood?.left ||
        now?.top !== stood?.top ||
        now?.width !== stood?.width ||
        now?.height !== stood?.height
      );
    };
    const scrolled = ({ target }: Event) => {
      if (target instanceof Element && target.closest(".hint-panel")) return;
      close();
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") close();
    };
    // A dialog or a panel of ours, and anything drawn above that pushes the frame.
    const drawn = new MutationObserver(() => {
      if (!allowed() || moved()) close();
    });
    drawn.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    const seen = new IntersectionObserver((entries) => {
      if (entries.some((entry) => !entry.isIntersecting)) close();
    });
    if (frame.current !== null) seen.observe(frame.current);
    // A frame can shrink with no scroll and no resize of the window, and the card
    // would stay where the name was. An observer also reports once as it starts.
    const reshaped = new ResizeObserver(() => {
      if (moved()) close();
    });
    if (frame.current !== null) reshaped.observe(frame.current);
    window.addEventListener("scroll", scrolled, true);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      drawn.disconnect();
      seen.disconnect();
      reshaped.disconnect();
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
      yields={shown.state === "pointed"}
    />
  );
}
