import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { actionSendQuery, sendState } from "./action-send";

/** Asks after one send until it ends, then has the page ask its apps again (D17). */
function SendWatch({ sendId }: { sendId: string }) {
  const client = useQueryClient();
  const send = useQuery(actionSendQuery(sendId));
  const finished = sendState(send.data, false) !== "waiting";
  useEffect(() => {
    if (finished) void client.invalidateQueries({ queryKey: ["live"] });
  }, [finished, client]);
  return null;
}

/**
 * For whoever mounts an action's panel: a closed panel asks no more, so the
 * sends it started are watched here. `watched` draws nothing.
 */
export function useSendWatch() {
  const [sends, setSends] = useState<readonly string[]>([]);
  const watch = useCallback((sendId: string) => {
    setSends((all) => [...all, sendId]);
  }, []);
  return {
    watch,
    watched: sends.map((id) => <SendWatch key={id} sendId={id} />),
  };
}
