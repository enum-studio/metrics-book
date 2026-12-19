import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { useState } from "react";
import { Refused } from "../admin/ui";
import { api, read } from "../api/client";
import { LongText } from "../pages/blocks/records/long-text";
import { BlockFailure } from "../pages/blocks/state";
import { readable, valueText } from "../shell/text";
import { Loading } from "../shell/states";
import { meQuery } from "../shell/theme";

type FollowUpAction = {
  name: string;
  label: string;
  /** The limits of the explanation the action takes. */
  min?: number;
  max?: number;
};
export const followUpQuery = (type: string, id: string) =>
  queryOptions({
    queryKey: ["follow-up", type, id],
    queryFn: () =>
      read(
        api.GET("/api/v1/records/{type}/{id}/history", {
          params: { path: { type, id } },
        }),
      ),
    staleTime: 30_000,
  });
export function FollowUp({
  type,
  id,
  action,
}: {
  type: string;
  id: string;
  action?: FollowUpAction;
}) {
  const hash = useLocation({ select: (location) => location.hash });
  const opened = hash.replace(/^#/, "") === `record-${id}`;
  const query = useQuery({ ...followUpQuery(type, id), enabled: opened });
  const me = useQuery(meQuery).data;
  const latest = query.data?.records.at(-1);
  const client = useQueryClient();
  const [explanation, setExplanation] = useState("");
  const write = useMutation({
    mutationFn: async (name: string) => {
      const result = await read(
        api.POST("/api/v1/actions/{name}", {
          params: { path: { name } },
          body: { record_id: id, fields: { text: explanation.trim() } },
        }),
      );
      if (result.status !== "done")
        throw new Error("The action did not close the follow-up.");
    },
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({
          queryKey: followUpQuery(type, id).queryKey,
        }),
        client.invalidateQueries({ queryKey: ["notifications"] }),
        client.invalidateQueries({ queryKey: ["pages", "annotations"] }),
        client.invalidateQueries({ queryKey: ["pages", "custom-data"] }),
      ]);
    },
  });
  const canExplain =
    action !== undefined &&
    me?.kind === "person" &&
    latest?.fields.assignee === me.id &&
    latest.fields.status === "open" &&
    !latest.hidden &&
    !write.isSuccess;
  return (
    <section id={`record-${id}`}>
      <Link to="/inbox" hash={`record-${id}`} className="underline">
        Follow-up
      </Link>
      {opened && (
        <>
          {query.isPending && <Loading what="the follow-up" />}
          {query.error && <BlockFailure error={query.error} />}
          {latest && (
            <p>
              Status:{" "}
              {readable(
                write.isSuccess ? "done" : valueText(latest.fields.status),
              )}
            </p>
          )}
          {canExplain && (
            <form
              className="mt-2 space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (explanation.trim() && !write.isPending)
                  write.mutate(action.name);
              }}
            >
              <LongText
                field={{
                  name: "explanation",
                  type: "text",
                  required: true,
                  ...(action.min !== undefined && { min: action.min }),
                  ...(action.max !== undefined && { max: action.max }),
                }}
                defaultValue=""
                onChange={setExplanation}
              />
              <p className="text-meta text-ink-secondary">
                Your explanation will appear on the trend chart.
              </p>
              <button
                type="submit"
                className="mb-button primary"
                disabled={!explanation.trim() || write.isPending}
              >
                {write.isPending ? "Saving…" : action.label}
              </button>
            </form>
          )}
          <Refused error={write.error} />
        </>
      )}
    </section>
  );
}
