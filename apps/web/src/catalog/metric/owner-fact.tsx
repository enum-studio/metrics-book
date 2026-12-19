import { useQuery } from "@tanstack/react-query";
import { sentence } from "../../shell/text";
import { meQuery } from "../../shell/theme";
import { isTemplateLibraryId } from "./identity";
import { OwnerLine, ownersQuery } from "./ownership";
import { isUnlisted } from "./unlisted";

/** The signed-in directory's owners for a metric, once a person is signed in. */
function useDirectoryOwners(name: string) {
  const library = isTemplateLibraryId(name);
  const me = useQuery({ ...meQuery, enabled: !library });
  const signedIn = !library && me.data && me.data.kind !== "anonymous";
  const owners = useQuery({ ...ownersQuery(name), enabled: signedIn === true });
  return {
    library,
    owners: signedIn ? owners.data : undefined,
    unlisted: isUnlisted(owners.error),
  };
}

/** Whether the api keeps no owners for the metric, as for a hidden one. */
export function useUnlisted(name: string): boolean {
  return useDirectoryOwners(name).unlisted;
}

/** Whether OwnerFact names an owner rather than "Not assigned". */
export function useHasBusinessOwner(name: string, sampleOwner?: string) {
  const { library, owners } = useDirectoryOwners(name);
  if (owners) return owners.owner !== null || owners.owner_team !== null;
  return Boolean(sampleOwner) && !library;
}

/** The business owner: the signed-in directory's person, else the example owner, else the team when one is passed. */
export function OwnerFact({
  name,
  team,
  sampleOwner,
}: {
  name: string;
  team?: string;
  sampleOwner?: string;
}) {
  const { library, owners } = useDirectoryOwners(name);
  if (owners) return <OwnerLine owners={owners} followers={false} />;
  if (sampleOwner && !library)
    return (
      <>
        {sampleOwner} <span className="text-meta">(example)</span>
      </>
    );
  return team ? <span title={team}>{sentence(team)}</span> : "Not assigned";
}
