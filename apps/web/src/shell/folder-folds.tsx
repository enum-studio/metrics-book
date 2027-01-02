import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import { useOpenAddress } from "./sub-pages";

type Folds = ReadonlyMap<string, boolean>;
const NONE: Folds = new Map();

const FolderFoldsContext = createContext<{
  folds: Folds;
  set: (id: string, open: boolean) => void;
}>({ folds: NONE, set: () => undefined });

/** The folders of the menu the reader folded or unfolded here, by folder id. */
export const useFolderFolds = () => useContext(FolderFoldsContext);

/**
 * Keeps what the reader folds by hand until they open another address, in this
 * tab only: nothing is saved. It stands around the column and the phone's
 * drawer, so closing the drawer or narrowing the column forgets nothing, and an
 * address opened while neither is drawn still counts.
 */
export function FolderFolds({ children }: { children: ReactNode }) {
  const address = useOpenAddress();
  const [state, setState] = useState({ at: address, folds: NONE });
  const folds = state.at === address ? state.folds : NONE;
  if (state.at !== address) setState({ at: address, folds });
  const set = useCallback((id: string, open: boolean) => {
    setState((before) => ({
      ...before,
      folds: new Map(before.folds).set(id, open),
    }));
  }, []);
  const value = useMemo(() => ({ folds, set }), [folds, set]);
  return <FolderFoldsContext value={value}>{children}</FolderFoldsContext>;
}
