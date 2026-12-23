import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

/** Whether the page is drawn for a PDF or a PowerPoint, where nothing scrolls. */
export const FileLayout = createContext(false);

/** Up to this width, about a sheet of paper's, a file's columns stand closer. */
const COMPACT = 832;

/** Which columns one part of a wide table draws: from `from`, up to but not with `to`. */
export type ColumnPart = { from: number; to: number; last: boolean };

/**
 * Where each part of a wide table ends: the fewest parts whose columns fit in
 * `room`, with the columns spread evenly over them, so a year is two halves. A
 * part holds at least one column, however wide.
 */
export function partEnds(widths: readonly number[], room: number): number[] {
  const split = (most: number) => {
    const ends: number[] = [];
    let used = 0;
    let from = 0;
    widths.forEach((width, column) => {
      // Widths are fractions and the room is whole, so half a pixel still fits.
      const full = used + width > room + 0.5 || column - from === most;
      if (column > from && full) {
        ends.push(column);
        from = column;
        used = 0;
      }
      used += width;
    });
    return [...ends, widths.length];
  };
  const fewest = split(widths.length);
  let most = Math.ceil(widths.length / fewest.length);
  while (split(most).length > fewest.length) most += 1;
  return split(most);
}

/**
 * A table that scrolls sideways on a screen, whole in a file: when its columns
 * do not fit, it is drawn again as parts, each with the row names and the
 * Total, and a line saying which columns it holds. Paper prints the parts one
 * after another, and each is a slide of its own (page_powerpoint_capture.py).
 *
 * `draw` draws one part as a table whose header row holds the row names, the
 * part's columns, the repeated Total where there is one, then `closing`
 * columns, which only the last part draws.
 */
export function ColumnParts({
  columns,
  closing = 0,
  draw,
}: {
  columns: readonly string[];
  closing?: number;
  draw: (part: ColumnPart) => ReactNode;
}) {
  const file = use(FileLayout);
  const frame = useRef<HTMLDivElement>(null);
  const [fonts, setFonts] = useState(0);
  // The parts of these columns in this font; anything else is measured again.
  const key = JSON.stringify([columns, closing, fonts]);
  const [measured, setMeasured] = useState<{ key: string; ends: number[] }>();
  const ends = measured?.key === key ? measured.ends : undefined;
  useLayoutEffect(() => {
    const box = frame.current;
    const table = box?.querySelector("table");
    const cells = table?.tHead?.rows[0]?.cells;
    if (!file || ends !== undefined || !box || !table || cells === undefined)
      return;
    // Kept as it was measured: a print lays its page out wider and shrinks it
    // when anything on it is too wide, and the parts have to fit then too.
    box.toggleAttribute("data-compact", box.clientWidth <= COMPACT);
    const room = table.parentElement?.clientWidth ?? 0;
    // A narrow pivot lists its columns under each other, so none is out of sight.
    const listed = getComputedStyle(table).display !== "table";
    const all = [...cells].map((cell) => cell.getBoundingClientRect().width);
    const sum = (some: number[]) => some.reduce((most, each) => most + each, 0);
    const end = 1 + columns.length;
    const repeated = sum([
      ...all.slice(0, 1),
      ...all.slice(end, all.length - closing),
    ]);
    // The closing columns stand beside the last column, wherever that goes.
    const widths = all.slice(1, end);
    widths.push(
      (widths.pop() ?? 0) + sum(all.slice(Math.max(end, all.length - closing))),
    );
    setMeasured({
      key,
      ends:
        listed || table.getBoundingClientRect().width <= room + 0.5
          ? [columns.length]
          : partEnds(widths, room - repeated),
    });
  }, [file, ends, key, columns, closing]);
  useEffect(() => {
    if (!file || !("fonts" in document)) return;
    // The page's font may arrive after the table, with other widths.
    const again = () => {
      setFonts((before) => before + 1);
    };
    document.fonts.addEventListener("loadingdone", again);
    return () => {
      document.fonts.removeEventListener("loadingdone", again);
    };
  }, [file]);
  const whole = { from: 0, to: columns.length, last: true };
  if (!file) return draw(whole);
  if (ends === undefined || ends.length === 1)
    return <div ref={frame}>{draw(whole)}</div>;
  return (
    <div ref={frame} className="grid gap-(--density-gap)">
      {ends.map((to, index) => {
        const from = ends[index - 1] ?? 0;
        const first = columns[from] ?? "";
        const final = columns[to - 1] ?? "";
        const name = `${first === final ? first : `${first} to ${final}`}, part ${String(index + 1)} of ${String(ends.length)}`;
        return (
          <div key={from} data-column-part={name}>
            <p
              data-column-part-name
              className="mb-2 text-meta text-ink-secondary"
            >
              {name}
            </p>
            {draw({ from, to, last: index === ends.length - 1 })}
          </div>
        );
      })}
    </div>
  );
}
