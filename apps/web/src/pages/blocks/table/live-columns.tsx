/*
 * The columns of a table that an app's own backend answers (D17). The table
 * is read and drawn first: nothing here is waited for, and what goes wrong
 * here stays in these columns. A drawn table's script is handed them in its
 * data, values alone: no token and no address.
 */
import { useEffect, useState, type ReactNode } from "react";
import type { Column } from "../../../shell/data-table";
import { NoValue } from "../no-value";
import {
  LIVE_KEYS,
  liveKeys,
  liveRefs,
  liveText,
  type LiveValue,
} from "./live-data";
import { liveMissing } from "./live-file";
import {
  liveLoading,
  liveName,
  liveNotes,
  LiveSilent,
  liveUnder,
  useLiveAnswers,
  useLivePage,
} from "./live-parts";

/** Rows that change again this soon are asked about once. */
const SETTLES_MS = 250;

/** The keys once they have stood a moment; the first rows are asked at once. */
function useSettled(keys: readonly string[]): readonly string[] {
  const written = JSON.stringify(keys);
  const [settled, setSettled] = useState(written);
  useEffect(() => {
    if (written === settled) return;
    const timer = setTimeout(
      () => {
        setSettled(written);
      },
      settled === "[]" ? 0 : SETTLES_MS,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [written, settled]);
  return JSON.parse(settled) as string[];
}

export function useLiveColumns({
  live,
  rows,
  keyName,
  masked,
  file,
  unseen,
  drawing,
}: {
  /** The table's `live`, as the page file built it. */
  live: unknown;
  /** The rows on the screen; a drawing's, the rows it is given. */
  rows: readonly Readonly<Record<string, unknown>>[];
  keyName: string;
  /** The rows' keys came masked, or not at all: none is sent. */
  masked: boolean;
  /** A printed page or a picture: it holds the governed part alone. */
  file: boolean;
  /** The table is folded away, so no row is on the screen. */
  unseen: boolean;
  /** A script draws the rows: it holds these columns, the table has none. */
  drawing: boolean;
}) {
  const { page, partOf, given } = useLivePage();
  const refs = liveRefs(live);
  const found = given(refs);
  const drawn = file || masked ? [] : found;
  const froms = [...new Set(drawn.map(({ ref }) => ref.from))];
  const parts = froms.flatMap((from) => partOf(from) ?? []);
  const keys = useSettled(drawn.length === 0 ? [] : liveKeys(rows, keyName));
  const answers = useLiveAnswers(
    parts.map((part) => ({ part, keys })),
    unseen,
  );

  const names = drawn.map(({ ref, part, column }) => ({
    name: liveName(ref, column),
    from: `${part.label} · live`,
  }));
  const head: Column[] = names.map(({ name, from }, index) => {
    const said = `${name}, ${from}`;
    const twice = names.findIndex(
      (other) => other.name === name && other.from === from,
    );
    return {
      // A heading is its column's key: two parts may name a column alike.
      label: twice === index ? said : `${said} (${String(index + 1)})`,
      className:
        drawn[index]?.column.type === "integer" ||
        drawn[index]?.column.type === "decimal"
          ? "mb-table-num"
          : undefined,
      heading: (
        <span>
          {name} <span className="text-meta text-ink-muted">{from}</span>
        </span>
      ),
    };
  });

  // Where a part that failed says so: the first row that was asked about.
  const saysAt = rows.findIndex((row) => liveKeys([row], keyName).length > 0);
  const cells = (
    row: Readonly<Record<string, unknown>>,
    at: number,
  ): ReactNode[] => {
    const [key] = liveKeys([row], keyName);
    return drawn.map(({ ref, part, column }, index) => {
      const answer = answers[froms.indexOf(ref.from)];
      let content: ReactNode;
      if (key === undefined || answer === undefined) content = <NoValue />;
      else if (answer.isError)
        // Said once, in the part's first column.
        content =
          at === saysAt &&
          drawn.findIndex((each) => each.ref.from === ref.from) === index ? (
            <LiveSilent
              error={answer.error}
              label={part.label}
              retry={answer.refetch}
            />
          ) : (
            <NoValue />
          );
      else if (answer.data === undefined || !keys.includes(key))
        content = liveLoading;
      else {
        const value = answer.data.get(key)?.get(ref.column) ?? null;
        content = value === null ? <NoValue /> : liveText(value, column.type);
      }
      // One width before and after the answer, so nothing moves.
      return (
        <span
          key={`${ref.from}.${ref.column}`}
          className="inline-block w-32 whitespace-normal break-words align-top"
          data-live-cell
        >
          {content}
        </span>
      );
    });
  };

  /** A row's values as a drawing's data holds them: none until the app answered. */
  const values = (
    row: Readonly<Record<string, unknown>>,
    at: number,
  ): Record<string, LiveValue> => {
    if (!drawing || at >= LIVE_KEYS) return {};
    const [key] = liveKeys([row], keyName);
    return Object.fromEntries(
      drawn.flatMap(({ ref, column }): [string, LiveValue][] => {
        const answer = answers[froms.indexOf(ref.from)];
        const name = `${ref.from}.${ref.column}`;
        if (key === undefined) return [[name, null]];
        if (
          answer === undefined ||
          answer.isError ||
          answer.data === undefined ||
          !keys.includes(key)
        )
          return [];
        const value = answer.data.get(key)?.get(ref.column) ?? null;
        // A text is as long as a cell would write it, and no longer.
        return [
          [
            name,
            value !== null && column.type === "text"
              ? liveText(value, column.type)
              : value,
          ],
        ];
      }),
    );
  };

  // A drawing has no cell for a part that failed to say so in.
  const silent = drawing
    ? parts.flatMap((part, index) => {
        const answer = answers[index];
        return answer?.isError === true ? (
          <p
            key={`silent ${part.app}.${part.part}`}
            className="text-meta text-ink-secondary"
          >
            <LiveSilent
              error={answer.error}
              label={part.label}
              retry={answer.refetch}
            />
          </p>
        ) : (
          []
        );
      })
    : [];
  const under = liveUnder(
    [
      ...liveNotes({
        page,
        refs,
        file,
        ...(masked && {
          unasked: {
            froms: found.map(({ ref }) => ref.from),
            why: "this table's rows are masked",
          },
        }),
      }),
      ...silent,
    ],
    answers,
  );

  return {
    head: drawing ? [] : head,
    cells,
    /** The live cells of a row no app was asked about, such as the Total. */
    blank: drawing ? [] : drawn.map((): ReactNode => ""),
    under,
    /** What a CSV of the table says, since it holds none of these columns. */
    missing: liveMissing(page, refs),
    /** The live columns as a drawing's data names them, beside its metrics. */
    columns: (drawing ? drawn : []).map(({ ref, part, column }) => ({
      name: `${ref.from}.${ref.column}`,
      kind: "live",
      heading: liveName(ref, column),
      full_name: liveName(ref, column),
      type: column.type,
      ...(column.unit !== undefined && { unit: column.unit }),
      /** The app's label: where the values came from. */
      live: part.label,
    })),
    values,
  };
}
