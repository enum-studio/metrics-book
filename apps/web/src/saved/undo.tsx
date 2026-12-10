import { useEffect, useState } from "react";
import { refusalText } from "./queries";
import "./saved.css";

/** How long a change can be taken back. */
const UNDO_MS = 6000;

type Notice = { message: string; undo?: () => Promise<unknown> };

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
