import { keyNumbers } from "@metrics-book/charts/page-queries";
import type { TeamHome } from "../api/curation";
import type { Shell } from "../pages/data";

/**
 * The key numbers a home leads with when the person has pinned none. One team
 * leads: the picked one, or with none picked the person's first in the
 * project's order. Its curated home's numbers where an admin set some, else
 * its own list in shell.yml, else the project's: never another team's.
 * `team` names whose they are, and `curated` says whether they came from the
 * team's curated home. The api has already left out the ones the person may
 * not see.
 */
export function standardLead<
  T extends { dataset: string; name: string; tier: string | null },
>(
  visible: readonly T[],
  shell:
    | (Pick<Shell, "home" | "home_hidden" | "home_teams"> &
        Partial<Pick<Shell, "groups">>)
    | undefined,
  sections: readonly TeamHome[],
  selected: string,
): { leads: T[]; team: string | undefined; curated: boolean } {
  const declared = sections.filter((section) => section.declared);
  const order = [
    ...new Set((shell?.groups ?? []).flatMap((group) => group.teams ?? [])),
  ];
  const place = (role: string) => {
    const at = order.indexOf(role);
    return at < 0 ? order.length : at;
  };
  const team =
    selected === ""
      ? [
          ...declared.map((section) => section.role),
          ...(shell?.home_teams ?? [])
            .filter((listed) => listed.member)
            .map((listed) => listed.team),
        ].toSorted((left, right) => place(left) - place(right))[0]
      : selected;
  if (team !== undefined) {
    const home = declared.find((section) => section.role === team);
    const curated =
      home?.key_numbers === undefined
        ? []
        : keyNumbers(visible, home.key_numbers);
    if (curated.length > 0) return { leads: curated, team, curated: true };
    const listed = shell?.home_teams?.find((each) => each.team === team);
    const own = listed === undefined ? [] : keyNumbers(visible, listed.metrics);
    if (own.length > 0) return { leads: own, team, curated: false };
  }
  return {
    leads: keyNumbers(visible, shell?.home?.metrics, shell?.home_hidden),
    team: undefined,
    curated: false,
  };
}
