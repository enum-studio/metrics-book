import { type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";
import { MetricAlertAction } from "../../settings/metric-alert-action";
import { SaveInRow } from "../../shell/page-actions";
import { ResourceMeta } from "../../shell/resource-meta";
import type { Theme } from "../../shell/theme";
import { BarFoldContext } from "../bar-fit";
import type { Page } from "../data";
import { ExportMenu } from "../export-menu";
import type { FilterSearch } from "../filters";
import { classNames } from "./classes";
import type { Member } from "./placement";
import { pageAlertChoices } from "../metric-alert-choices";
import { movable } from "./typing";

/**
 * The layout's actions part: Save and the usage chip, Add to your space on a
 * fill page, Set up alert, Export, and the page's own actions. A row that places one button by its own
 * name draws the part with that `member` alone.
 */
export function ActionsPart({
  onBar,
  path,
  page,
  named,
  questions,
  added,
  own,
  live,
  waiting,
  signedIn,
  exportFilters,
  theme,
  present,
  options,
  saveStays = false,
  members,
  member,
  hidden = false,
}: {
  /** The buttons end the filters' row; else they stand beside the title. */
  onBar: boolean;
  path: string;
  page: Page;
  /** The page has an exact name, which Save, usage and questions need. */
  named: boolean;
  questions: "below" | "sheet";
  /** Add to your space, for the block that fills the window. */
  added?: ReactNode;
  /** The page's own actions, where this box is the one that holds them. */
  own?: ReactNode;
  /** The page on screen: an export and Present set no alert. */
  live: boolean;
  /** A filter the page needs is open. */
  waiting: boolean;
  signedIn: boolean;
  exportFilters: FilterSearch;
  theme: Theme;
  present: () => void;
  /** The layout's actions part, on the page on screen. */
  options?: Page["layout_definition"]["widths"]["desktop"]["settings"]["actions"];
  /** The layout leaves Save out of the top bar at this width. */
  saveStays?: boolean;
  /** The buttons this box draws; all of them where the layout names none. */
  members?: ReadonlySet<Member> | undefined;
  /** The one button this box is for. */
  member?: Member | undefined;
  /** The top bar carries its one button, so the box takes no room. */
  hidden?: boolean;
}) {
  const has = (name: Member) =>
    member === undefined ? (members?.has(name) ?? true) : member === name;
  const fold = useContext(BarFoldContext);
  const labels = options?.labels === "auto" ? undefined : options?.labels;
  const exporting = !waiting && has("actions.export") && (
    <ExportMenu
      signedIn={signedIn}
      page={page}
      filters={exportFilters}
      theme={theme}
      present={present}
    />
  );
  return (
    <div
      {...movable}
      data-mb-part="actions"
      data-labels={labels}
      data-counts={options?.counts}
      data-mb-action={member?.slice("actions.".length)}
      data-in-top-bar={hidden ? "" : undefined}
      className={[
        onBar
          ? "filter-actions flex items-center gap-2"
          : "page-actions flex flex-wrap items-center gap-2",
        classNames(options?.class),
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {named && (has("actions.save") || has("actions.usage")) && (
        <SaveInRow.Provider value={saveStays}>
          <ResourceMeta
            save={has("actions.save")}
            chips={has("actions.usage")}
            kind="page"
            target={path}
            label={page.title}
            questions={questions}
          />
        </SaveInRow.Provider>
      )}
      {has("actions.space") && added}
      {live && has("actions.alert") && (
        <MetricAlertAction
          key={path}
          context="page"
          {...pageAlertChoices(page)}
        />
      )}
      {/* The others fold into one button and it stays beside that. */}
      {onBar && fold !== null && exporting !== false
        ? createPortal(
            <div className="filter-actions" data-labels={labels}>
              {exporting}
            </div>,
            fold.beside,
          )
        : exporting}
      {own}
    </div>
  );
}
