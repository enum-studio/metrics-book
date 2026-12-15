import { useCallback, useEffect, useState, type RefObject } from "react";

/**
 * Grows an element over the whole screen and back. It is the same element, so
 * a map keeps its place, its zoom and what the reader chose. A browser without
 * full screen for a page's parts, as on an iPhone, fills its window instead.
 */
export function useFullScreen(element: RefObject<HTMLElement | null>) {
  const [full, setFull] = useState(false);
  const enter = () => {
    const frame = element.current;
    if (frame === null) return;
    const fill = () => {
      // The top layer, whatever the block stands in.
      frame.popover = "manual";
      frame.showPopover();
      setFull(true);
    };
    if (Reflect.has(frame, "requestFullscreen"))
      void frame.requestFullscreen().catch(fill);
    else fill();
  };
  const leave = useCallback(() => {
    if (document.fullscreenElement === element.current)
      void document.exitFullscreen();
    else {
      element.current?.removeAttribute("popover");
      setFull(false);
    }
  }, [element]);

  useEffect(() => {
    const follow = () => {
      setFull(
        element.current !== null &&
          document.fullscreenElement === element.current,
      );
    };
    document.addEventListener("fullscreenchange", follow);
    return () => {
      document.removeEventListener("fullscreenchange", follow);
    };
  }, [element]);

  useEffect(() => {
    if (!full) return;
    const keys = (event: KeyboardEvent) => {
      // A dialog over the map closes on its own Escape.
      const within = event.target instanceof Element ? event.target : null;
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        within?.closest("dialog") == null
      )
        leave();
    };
    // The page behind is out of sight, so the focus stays out of it too.
    const keep = ({ target }: FocusEvent) => {
      const frame = element.current;
      if (
        frame !== null &&
        target instanceof HTMLElement &&
        !frame.contains(target) &&
        target.closest("dialog, [popover]") === null
      )
        frame.querySelector<HTMLElement>("[data-full-screen]")?.focus();
    };
    document.addEventListener("keydown", keys);
    document.addEventListener("focusin", keep);
    return () => {
      document.removeEventListener("keydown", keys);
      document.removeEventListener("focusin", keep);
    };
  }, [element, full, leave]);
  return { full, enter, leave };
}
