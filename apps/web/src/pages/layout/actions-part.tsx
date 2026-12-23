import type { ReactNode } from "react";
import { MetricAlertAction } from "../../settings/metric-alert-action";
import { SaveInRow } from "../../shell/page-actions";
import { ResourceMeta } from "../../shell/resource-meta";
import type { Theme } from "../../shell/theme";
import type { Page } from "../data";
import { ExportMenu } from "../export-menu";
import type { FilterSearch } from "../filters";
import { pageAlertChoices } from "../metric-alert-choices";
import { movable } from "./typing";

/**
 * The layout's actions part: Save and the usage chip, Add to your space on a
 * fill page, Set up alert, and Export.
 */
export function ActionsPart({
  onBar,
  path,
  page,
  named,
  questions,
  added,
  live,
  waiting,
  signedIn,
  exportFilters,
  theme,
  present,
  options,
  saveStays = false,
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
  /** The page on screen: an export and Present set no alert. */
  live: boolean;
  /** A filter the page needs is open. */
  waiting: boolean;
  signedIn: boolean;
  exportFilters: FilterSearch;
  theme: Theme;
  present: () => void;
  /** The layout's actions part, on the page on screen. */
  options?: Page["layout_definition"]["widths"]["desktop"]["parts"]["actions"];
  /** The layout leaves Save out of the top bar at this width. */
  saveStays?: boolean;
}) {
  return (
    <div
      {...movable}
      data-mb-part="actions"
      data-labels={options?.labels === "auto" ? undefined : options?.labels}
      data-counts={options?.counts}
      className={
        onBar
          ? "filter-actions flex items-center gap-2"
          : "page-actions flex flex-wrap items-center gap-2"
      }
    >
      {named && (
        <SaveInRow.Provider value={saveStays}>
          <ResourceMeta
            kind="page"
            target={path}
            label={page.title}
            questions={questions}
          />
        </SaveInRow.Provider>
      )}
      {added}
      {live && (
        <MetricAlertAction
          key={path}
          context="page"
          {...pageAlertChoices(page)}
        />
      )}
      {!waiting && (
        <ExportMenu
          signedIn={signedIn}
          page={page}
          filters={exportFilters}
          theme={theme}
          present={present}
        />
      )}
    </div>
  );
}
