import { useEffect, useState } from "react";
import { refusalText } from "./queries";
import "./saved.css";

/** How long a change can be taken back. */
const UNDO_MS = 6000;

type Notice = { message: string; undo?: () => Promise<unknown> };

const atFoot = new Set<HTMLElement>();

function makeRoom() {
  const style = document.documentElement.style;
  if (atFoot.size === 0) {
    style.removeProperty("--save-notice-room");
    return;
  }
  const tallest = Math.max(...[...atFoot].map((each) => each.offsetHeight));
  style.setProperty(
    "--save-notice-room",
    `calc(${String(tallest)}px + var(--space-2))`,
  );
}

/**
 * The ref of a notice Save shows at the foot of the window: an export's notice
 * stands there too on a phone, and keeps above it by this much
 * (pages/dashboard.css).
 */
export function saveNoticeRoom(element: HTMLElement | null) {
  if (element === null) return;
  atFoot.add(element);
  const sizes =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(makeRoom)
      : undefined;
  sizes?.observe(element);
  makeRoom();
  return () => {
    sizes?.disconnect();
    atFoot.delete(element);
    makeRoom();
  };
}

/**
 * The notice that says what changed and, when it can be taken back, offers
 * Undo, as the views bar does
 * after a delete. The clock waits while Undo is running, while its refusal is
 * shown and while focus is inside the notice, so it never leaves under a
 * keyboard user. Returns the function to show a notice and the element to render.
 */
export function useUndoNotice() {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [holding, setHolding] = useState(false);
  const idle = !running && failure === null && !holding;

  useEffect(() => {
    if (notice === null || !idle) return;
    const timer = setTimeout(() => {
      setNotice(null);
    }, UNDO_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [notice, idle]);
  useEffect(() => {
    if (notice === null) setHolding(false);
  }, [notice]);

  const show = (message: string, undo?: () => Promise<unknown>) => {
    setFailure(null);
    setRunning(false);
    setNotice({ message, undo });
  };
  // Nothing renders until there is a change to report, so the page holds no empty status region.
  const element = notice !== null && (
    <div
      ref={saveNoticeRoom}
      className="saved-undo"
      role="status"
      onFocus={() => {
        setHolding(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setHolding(false);
      }}
    >
      <span>{notice.message}</span>
      {notice.undo !== undefined && (
        <button
          type="button"
          className="saved-undo-action"
          disabled={running}
          onClick={() => {
            setRunning(true);
            setFailure(null);
            void notice.undo?.().then(
              () => {
                setRunning(false);
                setNotice(null);
              },
              (error: unknown) => {
                setRunning(false);
                setFailure(refusalText(error, "That could not be undone."));
              },
            );
          }}
        >
          Undo
        </button>
      )}
      {failure !== null && <span role="alert">{failure}</span>}
    </div>
  );
  return { show, element };
}
