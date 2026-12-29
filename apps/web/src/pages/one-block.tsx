import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { ErrorState, Loading } from "../shell/states";
import { useShownTheme } from "../shell/theme";
import { KeepsItsOwn } from "./block-address";
import { BLOCKS } from "./blocks";
import { PinnedBlock } from "./content";
import { pageQuery } from "./data";
import {
  blockChoiceKeys,
  blockChoices,
  offeredBlockChoices,
  openFilters,
} from "./filters";
import { PageReadContext, pageReadQuery } from "./page-read";
import { usePageFilters } from "./use-filters";
import { usePageViewer } from "./viewer";

/**
 * One block of a page, away from it: the page's definition, then the page read
 * of this block alone, with the filters it keeps or the page's own. Your space
 * draws a kept block with it, and Ask AI one it found.
 */
export function useOneBlock(
  path: string,
  place: string,
  kept: Record<string, string | string[]>,
) {
  const page = useQuery(pageQuery(path));
  const viewer = usePageViewer(true);
  const values = usePageFilters(kept, page.data?.filters, page.data?.days);
  // The step or split the block was kept with, under the name it has now.
  const choices = useMemo(() => {
    const [choice] = Object.values(blockChoices(kept));
    const sections = page.data?.sections ?? [];
    const key = blockChoiceKeys(sections)[place];
    const chosen =
      choice === undefined || key === undefined || values === undefined
        ? {}
        : offeredBlockChoices(sections, { [key]: choice }, values);
    return { chosen };
  }, [kept, place, page.data?.sections, values]);
  const own = useMemo(
    () => ({
      ...Object.fromEntries(
        Object.entries(kept).filter(([name]) =>
          (page.data?.filters ?? []).includes(name),
        ),
      ),
      ...choices.chosen,
    }),
    [kept, page.data?.filters, choices],
  );
  // Kept before the page came to need a filter, the block has no value for it.
  const [open] = openFilters(page.data?.filter_definitions ?? [], own);
  const places = useMemo(() => [place], [place]);
  const read = pageReadQuery(
    path,
    own,
    null,
    viewer ?? null,
    "interactive",
    places,
  );
  useQuery({
    ...read,
    notifyOnChangeProps: [],
    ...(!(
      page.data !== undefined &&
      values !== undefined &&
      viewer !== undefined &&
      open === undefined
    ) && { enabled: false }),
  });
  return { page, place, values, choices, own, open, read };
}

export function OneBlock({
  one: { page, place, values, choices, read },
  name,
  namedAbove,
}: {
  one: ReturnType<typeof useOneBlock>;
  /** What is loading, for a screen reader. */
  name: string;
  /** The name its card already shows, so the block's title is not drawn twice. */
  namedAbove?: string;
}) {
  const theme = useShownTheme();
  if (page.isError) return <ErrorState error={page.error} />;
  if (page.data === undefined || values === undefined)
    return <Loading what={name} />;
  return (
    // By block, so what was set on one never shows on the next in its place.
    <KeepsItsOwn key={`${page.data.path} ${place}`}>
      <PageReadContext.Provider value={read}>
        <PinnedBlock
          page={page.data}
          place={place}
          filters={values}
          theme={theme}
          blocks={BLOCKS}
          choices={choices}
          {...(namedAbove !== undefined && { namedAbove })}
        />
      </PageReadContext.Provider>
    </KeepsItsOwn>
  );
}
