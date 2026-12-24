/*
 * The columns of a table that an app's own backend answers (D17). The table
 * is read and drawn first: nothing here is waited for, and what goes wrong
 * here stays in these columns. A drawn table's script is handed them in its
 * data, values alone: no token and no address.
 */
import { useEffect, useState, type ReactNode } from "react";
import type { Column } from "../../../shell/data-table";
import { readable } from "../../../shell/text";
import {
  LIVE_KEYS,
  liveKeys,
  liveRefs,
  liveShown,
  liveText,
  type LiveValue,
} from "./live-data";
import { liveMissing } from "./live-file";
import {
  liveLoading,
  liveName,
  liveNone,
  LiveSource,
  liveState,
  liveUnder,
  useLiveAnswers,
  useLiveNotes,
  useLivePage,
  useRefresh,
  useTryAgain,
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
  headings,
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
  /** The table's own column headings, as shown. */
  headings: readonly string[];
}) {
  const { page, partOf, given } = useLivePage();
  const refs = liveRefs(live);
  const found = given(refs);
  const drawn = file || masked ? [] : found;
  const froms = [...new Set(drawn.map(({ ref }) => ref.from))];
  const parts = froms.flatMap((from) => partOf(from) ?? []);
  const present = drawn.length === 0 ? [] : liveKeys(rows, keyName);
  const keys = useSettled(present);
  // Keys asked about, or about to be.
  const asking = keys.length > 0 || present.length > 0;
  const answers = useLiveAnswers(
    parts.map((part) => ({ part, keys })),
    unseen,
  );

  const refresh = useRefresh();
  const tryAgain = useTryAgain();
  // The apps in the order their first column was named; each one's columns
  // stand together.
  const apps = [...new Set(drawn.map(({ part }) => part.app))];
  const grouped = apps.flatMap((app) =>
    drawn.filter(({ part }) => part.app === app),
  );
  /** The app's line, as its band and a drawing's notes hold it. */
  const source = (app: string) => {
    const label = parts.find((part) => part.app === app)?.label ?? app;
    const state = liveState(
      label,
      parts.flatMap((part, at) => (part.app === app ? [answers[at]] : [])),
      asking,
    );
    return (
      <LiveSource
        app={app}
        label={label}
        state={state}
        spread
        again={() => {
          (state.kind === "silent" ? tryAgain : refresh)(app);
        }}
      />
    );
  };
  const bands = new Map(
    apps.map((app) => {
      const label = parts.find((part) => part.app === app)?.label ?? app;
      return [app, { key: app, label: `${label}, live`, heading: source(app) }];
    }),
  );

  const names = grouped.map(({ ref, column }) => liveName(ref, column));
  const head: Column[] = grouped.map(({ part, column }, index) => {
    const name = names[index] ?? "";
    const band = bands.get(part.app);
    const numeric =
      column.type === "integer" ||
      column.type === "decimal" ||
      column.type === "date" ||
      column.type === "timestamp";
    // A card has no band over its value: a name two columns share says whose.
    const shared =
      names.filter((other) => other === name).length > 1 ||
      headings.includes(name);
    // Two parts of one app may name a column alike: the part tells them apart.
    const twin = grouped.some(
      (other, at) =>
        names[at] === name &&
        other.part.app === part.app &&
        other.part.part !== part.part,
    );
    const which = twin ? `, ${readable(part.part)}` : "";
    const said = shared ? `${name}, ${part.label}${which}` : name;
    return {
      label: said,
      key: `live ${String(index)}`,
      band,
      className: numeric ? "mb-table-num" : undefined,
      heading: (
        <span className={`inline-block ${width(part.app)}`}>
          {`${name}${which}`}
        </span>
      ),
    };
  });
  /** One width before and after the answer, so nothing moves. */
  function width(app: string) {
    return grouped.filter(({ part }) => part.app === app).length === 1
      ? "w-52"
      : "w-32";
  }

  const cells = (row: Readonly<Record<string, unknown>>): ReactNode[] => {
    const [key] = liveKeys([row], keyName);
    return grouped.map(({ ref, part, column }) => {
      const answer = answers[froms.indexOf(ref.from)];
      let content: ReactNode = null;
      if (key === undefined || answer === undefined || answer.isError)
        content = null;
      else if (answer.data === undefined || !keys.includes(key))
        content = liveLoading(column.type === "date" ? "w-12" : "w-8");
      else {
        // Undefined where the app said nothing of it; null where it has none.
        const value = answer.data.get(key)?.get(ref.column);
        if (value !== undefined)
          content = value === null ? liveNone : liveShown(value, column.type);
      }
      return (
        <span
          key={`${ref.from}.${ref.column}`}
          className={`inline-block whitespace-normal break-words align-top ${width(part.app)}`}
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

  const notes = useLiveNotes({
    page,
    refs,
    file,
    ...(masked && {
      unasked: {
        froms: found.map(({ ref }) => ref.from),
        why: "this table's rows are masked",
      },
    }),
  });
  // A drawing has no band, so each app's line stands under it.
  const under = liveUnder({
    lost: notes.lost,
    lines: [
      ...notes.lines,
      ...(drawing ? apps.map((app) => <div key={app}>{source(app)}</div>) : []),
    ],
  });

  return {
    head: drawing ? [] : head,
    cells,
    /** The live cells of a row no app was asked about, such as the Total. */
    blank: drawing ? [] : grouped.map((): ReactNode => ""),
    under,
    /** What is left out alone, where the table's rows are not drawn. */
    left: liveUnder(notes),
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
