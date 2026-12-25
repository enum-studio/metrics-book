import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { Bell } from "lucide-react";
import { useAlertsCount } from "../inbox/data";
import { WORDS } from "./nav-contract/words";
import { meQuery } from "./theme";
import { useSectionOn } from "./ui";

/**
 * The bell that opens Alerts, with what is unread or waits
 * for an answer. Only a signed-in person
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
  const { unread, waiting, all } = useAlertsCount();
  // What an assistant asks for is answered on a page of its own, which is one of these.
  const asked = useLocation({
    select: ({ pathname }) => pathname.startsWith("/requests/"),
  });
  return (
    <Link
      to="/inbox"
      aria-label={WORDS.alertsUnread(unread, waiting)}
      title="Alerts"
      data-alerts-bell
      {...(asked && { "aria-current": "page" as const })}
      activeProps={{ "aria-current": "page" }}
      className={`alerts-bell relative ${className}`}
    >
      <Bell size={size} strokeWidth={1.75} aria-hidden="true" />
      {all > 0 && (
        <span data-inbox-count className="alerts-bell-count" aria-hidden="true">
          {all > 99 ? "99+" : all}
        </span>
      )}
    </Link>
  );
}
