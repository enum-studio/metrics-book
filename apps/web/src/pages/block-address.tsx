import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

/** What readers set on blocks, by the keys the address holds it under. */
type Held = Readonly<Record<string, unknown>>;
type Change = (
  next: (previous: Held) => Record<string, string | string[] | undefined>,
  options?: { replace?: boolean },
) => void;

const KeptHere = createContext<{ held: Held; change: Change } | undefined>(
  undefined,
);

/**
 * What a reader set on a block that a link should carry: a trend's table, a
 * table's sort, search and open rows, a map's place. On a page the address
 * holds it, so a shared link and Back bring it again. Under `KeepsItsOwn` the
 * block holds it itself. A block changes the address through here alone: a
 * navigation of its own would take a reader of an answer off the search page.
 */
export function useBlockAddress(): readonly [Held, Change] {
  const kept = useContext(KeptHere);
  const search = useLocation({ select: (location) => location.search });
  const navigate = useNavigate();
  const write = useCallback<Change>(
    (next, { replace = false } = {}) => {
      void navigate({
        to: ".",
        search: (previous: Held) => next(previous),
        replace,
        resetScroll: false,
      });
    },
    [navigate],
  );
  return kept === undefined ? [search, write] : [kept.held, kept.change];
}

/**
 * Around a block drawn away from its page, in an answer in search or in Your
 * space: the address there is another screen's, which has no place for what is
 * set on the block, and two such blocks can stand at the same place of two
 * pages. It lasts as long as the block is on screen.
 */
export function KeepsItsOwn({ children }: { children: ReactNode }) {
  const [held, setHeld] = useState<Held>({});
  const value = useMemo(
    () => ({
      held,
      change: ((next) => {
        setHeld(next);
      }) satisfies Change,
    }),
    [held],
  );
  return <KeptHere.Provider value={value}>{children}</KeptHere.Provider>;
}
