import { keyNumbers } from "@metrics-book/charts/page-queries";
import type { TeamHome } from "../api/curation";
import type { Shell } from "../pages/data";

/**
 * The key numbers a home leads with when the person has pinned none: the
 * picked team's, its first team's where none is picked, and the project's
 * where that team has none. `team` says whose they are. The api has already
 * left out the ones the person may not see.
 */
export function standardLead<
  T extends { dataset: string; name: string; tier: string | null },
>(
  visible: readonly T[],
  shell: Pick<Shell, "home" | "home_hidden"> | undefined,
  sections: readonly TeamHome[],
  selected: string,
): { leads: T[]; team: TeamHome | undefined } {
  const team = sections.find(
    (home) => home.declared && (selected === "" || home.role === selected),
  );
  const theirs =
    team?.key_numbers === undefined
      ? []
      : keyNumbers(visible, team.key_numbers);
  return theirs.length > 0
    ? { leads: theirs, team }
    : {
        leads: keyNumbers(visible, shell?.home?.metrics, shell?.home_hidden),
        team: undefined,
      };
}
