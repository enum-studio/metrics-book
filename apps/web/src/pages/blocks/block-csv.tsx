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
import { BlockIdContext } from "../page-read";
import { PicturedBlock } from "./block-image";
import { csvText } from "./csv";
import { DownloadMenu } from "./download-menu";
import { DownloadText, useCsvOffered } from "./download-csv";

/** The lines one figure puts into its block's file, as CSV text. */
type Part = { order: number; headings: string; body: string };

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
  /** The file is switched off but the block has a picture: the menu offers that alone. */
  imageOnly: boolean;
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
  if (placed.text !== undefined)
    return <DownloadText name={`${placed.name}.csv`} text={placed.text} />;
  return placed.imageOnly ? <DownloadMenu /> : null;
}

/** A page drawn inside a block, such as a place opened on a map, keeps its own downloads. */
export function CsvScope({ children }: { children: ReactNode }) {
  return (
    <Report.Provider value={undefined}>
      <Place.Provider value={undefined}>
        <PicturedBlock.Provider value={undefined}>
          {children}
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

/** `useCsvLines` where no hook can stand, such as inside a render prop. */
export function CsvLines(props: {
  headings: readonly string[];
  lines: readonly (readonly unknown[])[] | null;
}) {
  useCsvLines(props.headings, props.lines);
  return null;
}

/**
 * The download of a block whose figures report their own lines: one icon for
 * all of them, above the block. A block that draws its own icon reports none.
 * Inside another of these, the outer one collects, and its picture stands.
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
  const [first] = drawn;
  const text = useMemo(
    () =>
      offered && first !== undefined
        ? () => first.headings + drawn.map((part) => part.body).join("")
        : undefined,
    [offered, first, drawn],
  );
  const imageOnly = !offered && picture !== undefined;
  const placed = useMemo(
    () => ({ name, text, claim, first: claims[0], imageOnly }),
    [name, text, claim, claims, imageOnly],
  );
  if (outer !== undefined) return children;
  return (
    <Report.Provider value={report}>
      <PicturedBlock.Provider value={picture}>
        <Place.Provider value={placed}>
          {(text !== undefined || imageOnly) && claims.length === 0 && (
            <div
              data-block-csv=""
              className={`flex justify-end ${className}`}
              data-screen-only=""
            >
              {text === undefined ? (
                <DownloadMenu />
              ) : (
                <DownloadText name={`${name}.csv`} text={text} />
              )}
            </div>
          )}
          {children}
        </Place.Provider>
      </PicturedBlock.Provider>
    </Report.Provider>
  );
}
