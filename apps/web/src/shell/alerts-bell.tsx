import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bell } from "lucide-react";
import { inboxCountQuery } from "../inbox/data";
import { meQuery } from "./theme";
import { useSectionOn } from "./ui";

/**
 * The bell that opens Alerts, with the unread count. Only a signed-in person
 * has alerts, so the demo and a service account see no bell.
 */
export function AlertsBell({
  className,
  size = 16,
}: {
  className: string;
  size?: number;
}) {
  const { data: me } = useQuery(meQuery);
  const inboxOn = useSectionOn("inbox");
  if (me?.kind !== "person" || !inboxOn) return null;
  return <UnreadBell className={className} size={size} />;
}

function UnreadBell({ className, size }: { className: string; size: number }) {
  const { data } = useQuery(inboxCountQuery());
  const unread = data?.unread_count ?? 0;
  const label = unread > 0 ? `Alerts, ${String(unread)} unread` : "Alerts";
  return (
    <Link
      to="/inbox"
      aria-label={label}
      title="Alerts"
      data-alerts-bell
      activeProps={{ "aria-current": "page" }}
      className={`alerts-bell relative ${className}`}
    >
      <Bell size={size} strokeWidth={1.75} aria-hidden="true" />
      {unread > 0 && (
        <span data-inbox-count className="alerts-bell-count" aria-hidden="true">
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </Link>
  );
}
