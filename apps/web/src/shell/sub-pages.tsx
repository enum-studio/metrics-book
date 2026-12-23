import { useLocation, useParams } from "@tanstack/react-router";
import { useState } from "react";

/** The address of a page's own screen. */
export const pageAddress = (path: string) => `/pages/${path}`;

/**
 * The open address, written as `pageAddress` writes it: the router keeps a
 * colon or a percent sign in a key encoded, and a page's path does not.
 */
export function useOpenAddress() {
  const { _splat } = useParams({ strict: false });
  const pathname = useLocation({ select: (location) => location.pathname });
  return _splat !== undefined && pathname.startsWith("/pages/")
    ? pageAddress(_splat)
    : pathname;
}

/**
 * Which pages the reader folded or unfolded, by page path. A page starts
 * folded. The page the reader is on, or one of whose sub pages they are on, is
 * open, until they fold it there; moving to another address opens it again. A
 * fold the reader opens stays open while the sidebar is drawn, in this tab
 * only: nothing is saved.
 */
export function useSubPageFolds() {
  const address = useOpenAddress();
  const [state, setState] = useState<{
    at: string;
    folds: ReadonlyMap<string, boolean>;
  }>({ at: address, folds: new Map() });
  let { folds } = state;
  if (state.at !== address) {
    // A fold the reader closed counts only where they closed it.
    folds = new Map([...folds].filter(([, open]) => open));
    setState({ at: address, folds });
  }
  return {
    folds,
    set: (path: string, open: boolean) => {
      setState((before) => ({
        ...before,
        folds: new Map(before.folds).set(path, open),
      }));
    },
  };
}
