import { useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * The columns that leave a table `room` wide, given each column's least
 * width: the first of `give` first, until the rest fits or none is left to
 * give. One that left before a wider one comes back where it fits after all.
 */
export function columnsAway(
  widths: readonly number[],
  room: number,
  give: readonly number[],
): number[] {
  const away: number[] = [];
  let need = widths.reduce((sum, width) => sum + width, 0);
  for (const column of give) {
    // Widths are fractions and the room is whole, so half a pixel still fits.
    if (need <= room + 0.5) break;
    need -= widths[column] ?? 0;
    away.push(column);
  }
  for (const column of away.toReversed()) {
    const width = widths[column] ?? 0;
    if (need + width > room + 0.5) continue;
    need += width;
    away.splice(away.indexOf(column), 1);
  }
  return away;
}

const NONE: readonly number[] = [];

/**
 * Measures the table in `frame` and says which of its columns give way, again
 * whenever its rows or its frame's width change. `data-measure` draws every
 * column at its least width for the moment of measuring (data-matrix.css).
 */
export function useColumnsAway(
  frame: RefObject<HTMLElement | null>,
  give: readonly number[] | undefined,
): readonly number[] {
  const [away, setAway] = useState(NONE);
  const measure = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    measure.current = () => {
      const box = frame.current;
      const table = box?.querySelector("table");
      // The columns' own headings: a row of bands may stand over them.
      const rows = table?.tHead?.rows;
      const cells = rows?.[rows.length - 1]?.cells;
      if (give === undefined || !box || !table || cells === undefined) return;
      table.dataset["measure"] = "";
      // Read while every column shows, so what is away now cannot change it.
      const room = box.clientWidth;
      const widths = [...cells].map(
        (cell) => cell.getBoundingClientRect().width,
      );
      delete table.dataset["measure"];
      const next = columnsAway(widths, room, give);
      setAway((before) =>
        before.length === next.length &&
        before.every((column, index) => column === next[index])
          ? before
          : next,
      );
    };
    measure.current();
  });
  const fits = give !== undefined;
  useLayoutEffect(() => {
    const box = frame.current;
    if (!fits || box === null || !("ResizeObserver" in window)) return;
    let width = box.clientWidth;
    const observer = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      measure.current();
    });
    observer.observe(box);
    // The page's font may arrive after the table, with other widths.
    let gone = false;
    if ("fonts" in document)
      void document.fonts.ready.then(() => {
        if (!gone) measure.current();
      });
    return () => {
      gone = true;
      observer.disconnect();
    };
  }, [fits, frame]);
  return give === undefined ? NONE : away;
}
