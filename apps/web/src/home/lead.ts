import { keyNumbers } from "@metrics-book/charts/page-queries";
import type { TeamHome } from "../api/curation";
import type { Shell } from "../pages/data";

/**
 * The key numbers a home leads with when the person has pinned none. For the
 * picked team, or with none picked the person's first: its curated home's
 * numbers where an admin set some, else the team's own list in shell.yml.
 * Otherwise the project's. `team` names whose they are, and
 * `curated` says whether they came from the team's curated home. The api has
 * already left out the ones the person may not see.
 */
export function standardLead<
  T extends { dataset: string; name: string; tier: string | null },
>(
  visible: readonly T[],
  shell: Pick<Shell, "home" | "home_hidden" | "home_teams"> | undefined,
  sections: readonly TeamHome[],
  selected: string,
): { leads: T[]; team: string | undefined; curated: boolean } {
  const home = sections.find(
    (section) =>
      section.declared && (selected === "" || section.role === selected),
  );
  const curated =
    home?.key_numbers === undefined
      ? []
      : keyNumbers(visible, home.key_numbers);
  if (home !== undefined && curated.length > 0)
    return { leads: curated, team: home.role, curated: true };
  const declared = shell?.home_teams?.find(({ team, member }) =>
    selected === "" ? member : team === selected,
  );
  const own =
    declared === undefined ? [] : keyNumbers(visible, declared.metrics);
  if (declared !== undefined && own.length > 0)
    return { leads: own, team: declared.team, curated: false };
  return {
    leads: keyNumbers(visible, shell?.home?.metrics, shell?.home_hidden),
    team: undefined,
    curated: false,
  };
}
