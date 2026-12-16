import { useLocation } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useState, type ReactNode } from "react";
import { RowsContext, type RowsTarget } from "./open";

// The panel's code arrives with the first click, as its rows do.
const RowsPanel = lazy(() => import("./panel"));

/** Lets every number under it open its rows, and draws the one panel they share. */
export function RowsHost({ children }: { children: ReactNode }) {
  const [opened, setOpened] = useState<{
    target: RowsTarget;
    from: HTMLElement | null;
    path: string;
  } | null>(null);
  // Another screen has other numbers: the panel goes with the one it is from.
  const path = useLocation({ select: (location) => location.pathname });
  const open = useCallback(
    (target: RowsTarget, from: HTMLElement | null) => {
      setOpened({ target, from, path });
    },
    [path],
  );
  return (
    <RowsContext.Provider value={open}>
      {children}
      {opened !== null && opened.path === path && (
        <Suspense fallback={null}>
          <RowsPanel
            target={opened.target}
            opener={opened.from}
            close={() => {
              setOpened(null);
            }}
          />
        </Suspense>
      )}
    </RowsContext.Provider>
  );
}
