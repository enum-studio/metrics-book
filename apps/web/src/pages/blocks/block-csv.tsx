import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
  type ReactNode,
} from "react";
import { BlockIdContext } from "../page-read";
import { csvText } from "./csv";
import { DownloadText, useCsvOffered } from "./download-csv";

/** The lines one figure puts into its block's file, as CSV text. */
type Part = { order: number; headings: string; body: string };

const Report = createContext<
  ((key: string, part: Part | null) => void) | undefined
>(undefined);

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
 * Inside another of these, the outer one collects.
 */
export function BlockCsv({
  name,
  inputs,
  className = "",
  children,
}: {
  name: string;
  inputs: Readonly<Record<string, unknown>>;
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
  if (outer !== undefined) return children;
  const drawn = [...parts.values()].sort(
    (left, right) =>
      left.order - right.order || left.body.localeCompare(right.body),
  );
  const [first] = drawn;
  return (
    <Report.Provider value={report}>
      {offered && first !== undefined && (
        <div
          data-block-csv=""
          className={`flex justify-end ${className}`}
          data-screen-only=""
        >
          <DownloadText
            name={`${name}.csv`}
            text={() =>
              first.headings + drawn.map((part) => part.body).join("")
            }
          />
        </div>
      )}
      {children}
    </Report.Provider>
  );
}
