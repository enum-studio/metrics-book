import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { usePersonOnScreen } from "../../../api/account-reference";
import { actionSendQuery, sendState } from "./action-send";

/**
 * Asks after one send until it ends, then has the page ask its apps again (D17)
 * and is let go, so what the send gave back is held no longer than it is shown.
 */
function SendWatch({
  sendId,
  ended,
}: {
  sendId: string;
  ended: (sendId: string) => void;
}) {
  const client = useQueryClient();
  const send = useQuery(actionSendQuery(sendId, usePersonOnScreen()));
  const finished = sendState(send.data, false) !== "waiting";
  useEffect(() => {
    if (!finished) return;
    void client.invalidateQueries({ queryKey: ["live"] });
    ended(sendId);
  }, [finished, client, sendId, ended]);
  return null;
}

/**
 * For whoever mounts an action's panel: a closed panel asks no more, so the
 * sends it started are watched here. `watched` draws nothing.
 */
export function useSendWatch() {
  const [sends, setSends] = useState<readonly string[]>([]);
  const watch = useCallback((sendId: string) => {
    setSends((all) => (all.includes(sendId) ? all : [...all, sendId]));
  }, []);
  const ended = useCallback((sendId: string) => {
    setSends((all) => all.filter((id) => id !== sendId));
  }, []);
  return {
    watch,
    watched: sends.map((id) => (
      <SendWatch key={id} sendId={id} ended={ended} />
    )),
  };
}
