import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ConfirmButton } from "../admin/ui";
import { personalAlertsQuery, resetPersonalAlert } from "./personal-alert-data";
import { resetTeamAlert, type Alerts } from "./team-alert-data";

type Saved = {
  id: string;
  enabled: boolean;
  checking: boolean;
  last_checked_at: string | null;
  /** Its own last check failed and nothing has passed since. Null when withheld. */
  check_failed: boolean | null;
  /** That check is tried again by itself within minutes. */
  check_retries: boolean | null;
  /** The team whose alert it is, or null for the reader's own. */
  team: string | null;
  canReset: boolean;
};

/** The personal or team alert of this name; a project's alert is not one. */
function savedAlert(
  alerts: Alerts | undefined,
  name: string,
): Saved | undefined {
  const own = alerts?.alerts.find((each) => each.name === name);
  if (own) return { ...own, team: null, canReset: own.enabled };
  const team = alerts?.team_alerts.find((each) => each.name === name);
  return team && { ...team, canReset: team.enabled && team.can_edit };
}

const POLL_MS = 4000;
/** While a failed check waits for its next try, which comes within minutes. */
const RETRY_POLL_MS = 30_000;
/** Most checks end in seconds. After this the sheet says so and stops asking. */
const SLOW_MS = 120_000;

/**
 * The alert an open sheet shows, read again until its own check has ended or
 * takes longer than usual, and less often while a failed one waits for its next
 * try.
 */
export function useSavedAlert(name: string): {
  alert: Saved | undefined;
  slow: boolean;
} {
  const client = useQueryClient();
  const [slow, setSlow] = useState(false);
  const { data } = useQuery({
    ...personalAlertsQuery,
    refetchInterval: (query) => {
      const read = savedAlert(query.state.data, name);
      if (read?.check_retries) return RETRY_POLL_MS;
      return !slow && read?.checking ? POLL_MS : false;
    },
  });
  const alert = savedAlert(data, name);
  const checking = alert?.checking ?? false;
  useEffect(() => {
    if (!checking) return;
    const timer = setTimeout(() => {
      setSlow(true);
    }, SLOW_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
      // The check that just ended may have told the reader something.
      void client.invalidateQueries({ queryKey: ["notifications"] });
    };
  }, [checking, client]);
  const retries = alert?.check_retries ?? false;
  useEffect(() => {
    if (!retries) return;
    return () => {
      // The next try may have begun and ended between two reads.
      void client.invalidateQueries({ queryKey: ["notifications"] });
    };
  }, [retries, client]);
  return { alert, slow };
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** "08:12" today, "18 Dec, 08:12" before that, on the reader's clock. */
export function checkedAt(iso: string, now = new Date()) {
  const at = new Date(iso);
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    ...(!sameDay(at, now) && { day: "numeric", month: "short" }),
  }).format(at);
}

function checkText(alert: Saved, slow: boolean): string | null {
  if (alert.check_retries)
    return "The last check failed. It is tried again in a few minutes.";
  if (alert.check_failed)
    return alert.canReset
      ? "The last check failed. Press Reset to try again, or wait for the next data refresh."
      : "The last check failed. Wait for the next data refresh.";
  if (!alert.enabled) return null;
  if (alert.checking)
    return slow ? "The check is taking longer than usual." : "Checking now";
  return alert.last_checked_at === null
    ? "Checked after each data refresh."
    : `Checked ${checkedAt(alert.last_checked_at)}. Checked again after each data refresh.`;
}

/** When a check last passed or that it failed, and what checks the alert next. */
export function LastChecked({
  alert,
  slow,
}: {
  alert: Saved | undefined;
  slow: boolean;
}) {
  const text = alert && checkText(alert, slow);
  if (!text) return null;
  return (
    <p role="status" className="text-meta text-ink-secondary">
      {text}
    </p>
  );
}

/** Makes the alert start over: it is checked again and tells its people again. */
export function useReset() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, team }: Saved) => {
      await (team === null ? resetPersonalAlert(id) : resetTeamAlert(team, id));
    },
    // Also after a refusal: it says the alert is not as this screen shows it.
    // The preview stays: a reset changes no number and no limit.
    onSettled: () => {
      for (const queryKey of [personalAlertsQuery.queryKey, ["notifications"]])
        void client.invalidateQueries({ queryKey });
    },
  });
}

export function ResetButton({
  alert,
  reset,
}: {
  alert: Saved | undefined;
  reset: ReturnType<typeof useReset>;
}) {
  if (!alert?.canReset) return null;
  return (
    <ConfirmButton
      label="Reset"
      question={
        alert.team === null
          ? "You are told again if the alert still fires for the latest period. Its entries leave your inbox first."
          : "Everyone who gets this alert is told again if the alert still fires for the latest period. Its entries leave their inboxes first."
      }
      confirm="Reset alert"
      disabled={alert.checking || reset.isPending}
      onConfirm={() => {
        reset.mutate(alert);
      }}
    />
  );
}
