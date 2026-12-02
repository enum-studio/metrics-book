import { useQuery } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { usageListQuery, type UsageKind } from "../api/usage";
import { meQuery } from "../shell/theme";
import "./usage.css";

/**
 * One resource's reads in the list of its kind, joined by key. Undefined until
 * the list arrives or when the api refused it. Only a person may read usage,
 * so the demo's visitor never asks.
 */
export function useReads(kind: UsageKind, key: string) {
  const { data: me } = useQuery(meQuery);
  const list = useQuery({
    ...usageListQuery(kind),
    enabled: me?.kind === "person",
  });
  return list.data?.items.find((item) => item.key === key);
}

/** The count on a catalog row: how many people read it in 30 days; nothing when none did, so a new project's rows stay quiet. */
export function ReaderCount({
  kind,
  target,
}: {
  kind: UsageKind;
  target: string;
}) {
  const reads = useReads(kind, target);
  if (reads === undefined) return null;
  if (reads.people_30d === 0) return null;
  return (
    <span
      className="u-count"
      title={`Read by ${String(reads.people_30d)} ${reads.people_30d === 1 ? "person" : "people"} and ${String(reads.agents_30d)} ${reads.agents_30d === 1 ? "agent" : "agents"} in 30 days`}
    >
      <Users size={13} aria-hidden="true" />
      {reads.people_30d}
    </span>
  );
}
