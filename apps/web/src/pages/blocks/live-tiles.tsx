/*
 * The figures of a `kpi_tiles` block that an app's own backend answers (D17):
 * one for the whole part, or one for the open entity's key. The metric tiles
 * draw first, and what goes wrong here stays in these tiles.
 */
import { useQueries } from "@tanstack/react-query";
import { useContext, type ReactNode } from "react";
import { vars } from "../../shell/css-vars";
import { entityQuery } from "../entity";
import { PreviewIdentity } from "../preview-context";
import { usePdfLayout, usePrintMode } from "../print-mode";
import { csvWide, useCsvNotes } from "./block-csv";
import { liveRefs, liveShown, type LivePart } from "./table/live-data";
import { liveMissing } from "./table/live-file";
import {
  liveLoading,
  liveName,
  liveNone,
  LiveSource,
  liveState,
  liveUnder,
  silent,
  useLiveAnswers,
  useLiveNotes,
  useLivePage,
  useRefresh,
  useTryAgain,
} from "./table/live-parts";
import type { Parameter } from "./types";

export function useLiveTiles(
  /** The block's `live`, as the page file built it. */
  live: unknown,
  parameter: Parameter,
  /** How many columns the file of the block's own figures has. */
  columns: number,
): {
  tiles: ReactNode[];
  /** The lines of what is not here. */
  under: ReactNode;
  /** How many of the block's live figures have no tile. */
  absent: number;
} {
  const print = usePrintMode();
  const pdf = usePdfLayout();
  const preview = useContext(PreviewIdentity);
  const file = print !== null || pdf || preview !== undefined;
  const { page, partOf, given } = useLivePage();
  const refs = liveRefs(live);
  // The block's CSV holds no live figure, and says so as its other files do.
  useCsvNotes(csvWide(liveMissing(page, refs), columns));
  const found = file ? [] : given(refs);
  const opened =
    parameter === null || parameter.value === "" ? undefined : parameter;
  // A part with `by` takes the open entity's key, on that dimension's page.
  const lacksKey = (part: LivePart) =>
    part.by !== undefined && part.by !== opened?.dimension;
  const keyed = found.some(
    ({ part }) => part.by !== undefined && !lacksKey(part),
  );
  // Whether the key came masked is what the page's own read of the entity says.
  // Asked only where a key would leave, so no other page holds the query.
  const [entity] = useQueries({
    queries: (keyed && opened !== undefined ? [opened] : []).map((each) => ({
      ...entityQuery(each, each.value),
      enabled: true,
    })),
  });
  const isMasked = (part: LivePart) =>
    part.by !== undefined && entity?.data?.masked === true;
  const drawn = found.filter(({ part }) => !lacksKey(part) && !isMasked(part));
  // Without `by` there is one figure, under the empty key. A key waits for the
  // entity's read, which says whether it came masked where the page lists its
  // entities; what may leave at all is the api's to decide.
  const keysOf = (part: LivePart): string[] => {
    if (part.by === undefined) return [""];
    return opened === undefined || entity?.data === undefined
      ? []
      : [opened.value];
  };
  const froms = [...new Set(drawn.map(({ ref }) => ref.from))];
  const answers = useLiveAnswers(
    froms
      .flatMap((from) => partOf(from) ?? [])
      .map((part) => ({ part, keys: keysOf(part) })),
  );

  const refresh = useRefresh();
  const tryAgain = useTryAgain();
  const tiles = drawn.map(({ ref, part, column }) => {
    const answer = answers[froms.indexOf(ref.from)];
    const failed =
      part.by !== undefined && entity?.isError === true
        ? entity
        : answer?.isError === true
          ? answer
          : undefined;
    const [key] = keysOf(part);
    // Undefined where the app said nothing; null where it has none.
    const value =
      key === undefined ? undefined : answer?.data?.get(key)?.get(ref.column);
    const state =
      failed === undefined
        ? liveState(part.label, [answer], key !== undefined)
        : { ...silent(failed.error, part.label), busy: failed.isFetching };
    // A key still waiting for the entity's read is loading too.
    const waiting =
      failed === undefined && (key === undefined || answer?.data === undefined);
    const text =
      value === undefined || value === null
        ? ""
        : liveShown(value, column.type);
    const unknown = !waiting && value === undefined;
    return (
      <div
        key={`${ref.from}.${ref.column}`}
        data-kpi-tile
        data-live-tile
        data-mb-live="tile"
        className="mb-kpi"
      >
        <p data-kpi-label className="mb-kpi-label">
          {liveName(ref, column)}
        </p>
        {/* One line before and after the answer, so the tile keeps its size. */}
        <p
          // As long as "Unknown" while there is no figure.
          ref={vars({ "--value-length": String(text.length || 7) })}
          data-kpi-value
          data-live-cell
          title={text === "" ? undefined : text}
          className={
            column.type === "text"
              ? "mb-kpi-value whitespace-normal! break-words"
              : "mb-kpi-value"
          }
        >
          {waiting ? (
            liveLoading("w-24 h-4")
          ) : failed !== undefined || unknown ? (
            <span className="text-ink-muted">Unknown</span>
          ) : value === null ? (
            liveNone
          ) : (
            text
          )}
        </p>
        <LiveSource
          app={part.app}
          label={part.label}
          state={waiting ? { kind: "loading" } : state}
          again={() => {
            if (state.kind !== "silent") {
              refresh(part.app);
              return;
            }
            if (failed === entity)
              void entity?.refetch({ cancelRefetch: false });
            tryAgain(part.app);
          }}
        />
      </div>
    );
  });

  const fromsOf = (those: (part: LivePart) => boolean) =>
    found.filter(({ part }) => those(part)).map(({ ref }) => ref.from);
  const masked = fromsOf(isMasked);
  const under = liveUnder(
    useLiveNotes({
      page,
      refs,
      file,
      unasked:
        masked.length > 0
          ? { froms: masked, why: "this page's key is masked" }
          : {
              froms: fromsOf(lacksKey),
              why: "this page has no key to ask with",
            },
    }),
    "tiles-left-out space-y-1",
  );
  return { tiles, under, absent: refs.length - drawn.length };
}
