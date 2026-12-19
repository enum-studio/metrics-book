import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { brandFile, brandQuery } from "../../shell/brand";
import { readingTime } from "../../book/data";
import type { Theme } from "../../shell/theme";
import { PageTitle } from "../about";
import type { Page } from "../data";
import type { ExportFormat } from "../export-formats";
import type { PageFilters } from "../filters";
import { EntityHead } from "../page-head";
import { usePrintMode } from "../print-mode";

/** The brand's own logo, or its name, at the head of a printed statement; hidden on screen. */
function PrintLogo({ theme }: { theme: Theme }) {
  const { data: brand } = useQuery(brandQuery);
  if (brand === undefined) return null;
  // Only a logo the project drew: with just a dark one, the light path names
  // the core's logo, which a partner's statement must not carry.
  const own =
    theme === "dark"
      ? brand.ownLogoDark || brand.ownLogoLight
      : brand.ownLogoLight;
  const logo = own
    ? brandFile(brand, "logo", theme === "dark" && brand.ownLogoDark)
    : undefined;
  return (
    <div data-print-logo className="print-only">
      {logo === undefined ? (
        <span className="print-brand-name">{brand.name}</span>
      ) : (
        <img src={logo} alt={brand.name} />
      )}
    </div>
  );
}

/**
 * The layout's title part: the page's name with its hint, or on an entity page
 * the entity's header, with what paper and a slide write out under it. A guide
 * draws its own.
 */
export function TitlePart({
  page,
  filters,
  theme,
  entity,
  tabbed,
  folded,
  subtitleLine = false,
  exportFormat,
  waiting,
}: {
  page: Page;
  filters: PageFilters;
  theme: Theme;
  /** The live page's switcher beside its title; without it an entity page names its key. */
  entity?: ReactNode;
  /** The page has sub pages: the header then names their family. */
  tabbed: boolean;
  /** On screen, where the (?) beside the title can open the subtitle. */
  folded: boolean;
  /** The layout keeps the subtitle on its own line. */
  subtitleLine?: boolean;
  exportFormat?: ExportFormat;
  /** A filter the page needs is open. */
  waiting: boolean;
}) {
  const print = usePrintMode();
  const hinted = folded && !subtitleLine;
  return (
    <>
      {print !== null && <PrintLogo theme={theme} />}
      {page.parameter === null ? (
        <div className="page-title-line">
          <PageTitle page={page} subtitle={hinted ? page.subtitle : undefined}>
            <h1 className="page-title">
              {tabbed && page.family !== null ? page.family.title : page.title}
            </h1>
          </PageTitle>
        </div>
      ) : (
        <EntityHead
          page={page}
          filters={filters}
          entity={entity}
          lead={hinted ? page.subtitle : undefined}
          live={folded}
          exported={exportFormat === "pdf" || exportFormat === "pptx"}
          waiting={waiting}
          tabbed={tabbed}
          named={print === null}
        />
      )}
      {page.subtitle !== "" && !hinted && (
        <p className="page-note">{page.subtitle}</p>
      )}
      {readingTime(page.reading_minutes) !== null && (
        <p data-reading-time className="mt-1 text-meta text-ink-muted">
          {readingTime(page.reading_minutes)}
        </p>
      )}
    </>
  );
}
