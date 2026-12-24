import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { Vacant } from "../../shell/states";
import { BlockIdContext } from "../page-read";
import { PicturedBlock } from "./block-image";
import { csvText } from "./csv";
import { MenuDrawn } from "./download-menu";
import { DownloadText, useCsvOffered } from "./download-csv";

/** The lines one figure puts into its block's file, as CSV text. */
type Part = {
  order: number;
  headings: string;
  body: string;
  /** Says what the file does not hold: after the figures, and no file alone. */
  note?: boolean;
};

const Report = createContext<
  ((key: string, part: Part | null) => void) | undefined
>(undefined);

/** Where a figure offers its block's download in its own corner. */
type Placed = {
  name: string;
  /** The file, once a figure has reported lines. */
  text: (() => string) | undefined;
  /** The first figure to claim shows it; returns the release. */
  claim: (id: string) => () => void;
  first: string | undefined;
  /** The block shows nothing: it waits, failed or has no figure. */
  empty: boolean;
};
const Place = createContext<Placed | undefined>(undefined);

/**
 * The block's download in a figure's own corner, such as a tile's, so it
 * takes no row of its own. Only the first figure of the block that asks
 * shows it; the block then draws no row above.
 */
export function CsvInPlace() {
  const placed = useContext(Place);
  const id = useId();
  const claim = placed?.claim;
  useEffect(() => claim?.(id), [claim, id]);
  if (placed?.first !== id) return null;
  return <DownloadText name={`${placed.name}.csv`} text={placed.text} />;
}

/** Whether the block around this shows no figure: it waits, failed or drew nothing. */
export const useBlockEmpty = () => useContext(Place)?.empty === true;

/** A page drawn inside a block, such as a place opened on a map, keeps its own downloads. */
export function CsvScope({ children }: { children: ReactNode }) {
  return (
    <Report.Provider value={undefined}>
      <Place.Provider value={undefined}>
        <PicturedBlock.Provider value={undefined}>
          <MenuDrawn.Provider value={undefined}>
            <Vacant.Provider value={undefined}>{children}</Vacant.Provider>
          </MenuDrawn.Provider>
        </PicturedBlock.Provider>
      </Place.Provider>
    </Report.Provider>
  );
}

/**
 * Puts what a figure shows into its block's CSV for as long as it is drawn.
 * `lines` is null while there is nothing to show. `order` sorts the lines of
 * one block; a later block of a merged grid follows an earlier one.
 */
export function useCsvLines(
  headings: readonly string[],
  lines: readonly (readonly unknown[])[] | null,
  order = 0,
) {
  const report = useContext(Report);
  const key = useId();
  const block = Number(useContext(BlockIdContext)?.split(".")[1] ?? 0);
  const head = csvText([headings]);
  const body = lines === null ? "" : csvText(lines);
  useEffect(() => {
    report?.(
      key,
      body === ""
        ? null
        : { order: block * 1_000 + order, headings: head, body },
    );
  }, [report, key, block, order, head, body]);
  useEffect(
    () => () => {
      report?.(key, null);
    },
    [report, key],
  );
}

/** Sentences as lines of a file with so many columns. */
export const csvWide = (said: readonly string[], columns: number) =>
  said.map((each) => [
    each,
    ...Array.from({ length: columns - 1 }, () => null),
  ]);

/**
 * Lines on what the block's file does not hold (D17), after its figures' lines.
 * They are as wide as the figures' headings and make no file of their own.
 */
export function useCsvNotes(lines: readonly (readonly unknown[])[]) {
  const report = useContext(Report);
  const key = useId();
  const body = csvText(lines);
  useEffect(() => {
    report?.(
      key,
      body === ""
        ? null
        : { order: Number.MAX_SAFE_INTEGER, headings: "", body, note: true },
    );
  }, [report, key, body]);
  useEffect(
    () => () => {
      report?.(key, null);
    },
    [report, key],
  );
}

/** `useCsvLines` where no hook can stand, such as inside a render prop. */
export function CsvLines(props: {
  headings: readonly string[];
  lines: readonly (readonly unknown[])[] | null;
}) {
  useCsvLines(props.headings, props.lines);
  return null;
}

/** How many hold it now, and the hold itself, which returns its release. */
function useHolds() {
  const [holds, setHolds] = useState(0);
  const hold = useCallback(() => {
    setHolds((before) => before + 1);
    return () => {
      setHolds((before) => before - 1);
    };
  }, []);
  return [holds, hold] as const;
}

/**
 * The download of a block that does not draw its own icon: one above it, for
 * the lines its figures report and for its picture, whichever it has. A block
 * that drew nothing offers neither. Inside another of these, the outer one
 * collects, and its picture stands.
 */
export function BlockCsv({
  name,
  inputs,
  picture,
  className = "",
  children,
}: {
  name: string;
  inputs: Readonly<Record<string, unknown>>;
  /** The block its download's Download image shows; none offers no picture. */
  picture?: PicturedBlock;
  className?: string;
  children: ReactNode;
}) {
  const outer = useContext(Report);
  const offered = useCsvOffered(inputs);
  const [parts, setParts] = useState<ReadonlyMap<string, Part>>(new Map());
  const report = useCallback((key: string, part: Part | null) => {
    setParts((before) => {
      if (part === null && !before.has(key)) return before;
      const next = new Map(before);
      if (part === null) next.delete(key);
      else next.set(key, part);
      return next;
    });
  }, []);
  const [claims, setClaims] = useState<readonly string[]>([]);
  const claim = useCallback((id: string) => {
    setClaims((before) => [...before, id]);
    return () => {
      setClaims((before) => before.filter((one) => one !== id));
    };
  }, []);
  const drawn = useMemo(
    () =>
      [...parts.values()].sort(
        (left, right) =>
          left.order - right.order || left.body.localeCompare(right.body),
      ),
    [parts],
  );
  const first = drawn.find((part) => part.note !== true);
  const text = useMemo(
    () =>
      offered && first !== undefined
        ? // Two blocks of a merged grid may say the same, once is enough.
          () =>
            first.headings +
            drawn
              .filter((part) => part.note !== true)
              .map((part) => part.body)
              .join("") +
            [
              ...new Set(
                drawn
                  .filter((part) => part.note === true)
                  .map((part) => part.body),
              ),
            ].join("")
        : undefined,
    [offered, first, drawn],
  );
  const [menus, menuDrawn] = useHolds();
  const [vacancies, vacant] = useHolds();
  const empty = first === undefined && vacancies > 0;
  const placed = useMemo(
    () => ({ name, text, claim, first: claims[0], empty }),
    [name, text, claim, claims, empty],
  );
  const bare = claims.length === 0 && menus === 0 && !empty;
  // One pass later, since a figure that has just drawn may bring its own icon.
  const [above, setAbove] = useState(false);
  useEffect(() => {
    setAbove(bare);
  }, [bare]);
  if (outer !== undefined) return children;
  return (
    <Report.Provider value={report}>
      <PicturedBlock.Provider value={picture}>
        {above && bare && (
          <div
            data-block-csv=""
            className={`flex justify-end empty:hidden ${className}`}
            data-screen-only=""
          >
            <DownloadText name={`${name}.csv`} text={text} />
          </div>
        )}
        <Place.Provider value={placed}>
          <MenuDrawn.Provider value={menuDrawn}>
            <Vacant.Provider value={vacant}>{children}</Vacant.Provider>
          </MenuDrawn.Provider>
        </Place.Provider>
      </PicturedBlock.Provider>
    </Report.Provider>
  );
}
