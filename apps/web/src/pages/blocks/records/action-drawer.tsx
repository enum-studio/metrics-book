import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError, api, read } from "../../../api/client";
import { pressId } from "../../../api/press-id";
import { SideSheet } from "../../../shell/side-sheet";
import { Refused } from "../../../admin/ui";
import type { Action, RecordEntry } from "./data";
import { ActionSendStatus } from "../table/action-send";
import { RecordList } from "./list";
import { ActionField, fieldValues } from "./action-field";

import type { SignedInPageViewer } from "../../viewer";

// Long enough that the press which asked to delete, held down or doubled, does
// not also confirm what nobody has read.
const READY_AFTER_MS = 500;

export function ActionDrawer({
  action,
  entityKey,
  close,
  record,
  hide = false,
  viewer,
}: {
  action: Action;
  entityKey: string;
  close: () => void;
  record?: RecordEntry;
  hide?: boolean;
  viewer: SignedInPageViewer;
}) {
  const client = useQueryClient();
  const [confirmed, setConfirmed] = useState(false);
  // One press for the life of the drawer: saving again after a lost answer
  // finds the first send and sends nothing more.
  const [press] = useState(pressId);
  // An action on a connection or a handler sends; one on records writes here.
  const sends = !("records" in action.target);
  const label = hide
    ? "Hide record"
    : record === undefined
      ? action.label
      : "Edit record";
  // With no answer, or a server's error, a send may have happened all the same,
  // and a refusal of a later try does not say that it did not.
  const [lost, setLost] = useState(false);
  const write = useMutation({
    mutationFn: ({ data, confirm }: { data: FormData; confirm?: string }) => {
      if (hide && record !== undefined)
        return read(
          api.POST("/api/v1/actions/{name}", {
            params: { path: { name: action.name } },
            body: { record_id: record.id, hide: true },
          }),
        );
      const fields = fieldValues(action.fields, data);
      return read(
        api.POST("/api/v1/actions/{name}", {
          params: { path: { name: action.name } },
          body:
            record !== undefined
              ? { record_id: record.id, fields }
              : {
                  entity_key: entityKey,
                  fields,
                  ...(sends && { press_id: press }),
                  ...(confirm !== undefined && { confirm }),
                },
        }),
      );
    },
    onError: (error) => {
      if (sends && !refusal(error)) setLost(true);
    },
    onSuccess: async (result) => {
      if (result.status === "done")
        await Promise.all([
          client.invalidateQueries({ queryKey: ["pages", "records"] }),
          client.invalidateQueries({ queryKey: ["pages", "custom-data"] }),
          client.invalidateQueries({ queryKey: ["live"] }),
        ]);
    },
  });
  const error = write.error;
  // A delete is refused until the person has read what goes and said yes.
  const unconfirmed =
    error instanceof ApiError &&
    error.kind === "actions.unconfirmed" &&
    typeof error.detail?.value === "string"
      ? error.detail.value
      : undefined;
  // When that refusal came; the button waits a moment from then.
  const asked = unconfirmed === undefined ? undefined : write.submittedAt;
  const [seen, setSeen] = useState<number>();
  useEffect(() => {
    if (asked === undefined) return;
    const timer = setTimeout(() => {
      setSeen(asked);
    }, READY_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [asked]);
  const unread = asked !== undefined && seen !== asked;
  return (
    <SideSheet
      label={label}
      heading={
        <h2 className="text-section text-ink">
          {label} · <span className="break-all">{entityKey}</span>
        </h2>
      }
      opener={null}
      onClose={close}
      width="sm:max-w-md"
    >
      {"records" in action.target && (
        <section aria-label="Record history" className="mb-6">
          <h3 className="text-section mb-3">Record history</h3>
          <RecordList
            viewer={viewer}
            type={action.target.records}
            entityKey={entityKey}
            history
            expanded
          />
        </section>
      )}
      {write.isSuccess ? (
        write.data.status === "pending" && write.data.send_id !== undefined ? (
          <ActionSendStatus sendId={write.data.send_id} />
        ) : (
          <p role="status">Done</p>
        )
      ) : (
        <form
          className="flex flex-col gap-4"
          onChange={() => {
            setConfirmed(false);
            // What was read before no longer is what would be deleted.
            if (unconfirmed !== undefined) write.reset();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && event.repeat) event.preventDefault();
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            if (unconfirmed !== undefined)
              write.mutate({ data, confirm: unconfirmed });
            else if (
              (hide || (action.confirm === true && action.does !== "delete")) &&
              !confirmed
            )
              setConfirmed(true);
            else write.mutate({ data });
          }}
        >
          {hide && (
            <p>
              Hide this record from the current list? Its history will remain
              available.
            </p>
          )}
          {!hide &&
            action.fields.map((field) => (
              <ActionField
                key={field.name}
                field={field}
                current={record?.fields[field.name]}
                error={error}
              />
            ))}
          {lost && (
            <p role="alert" className="text-worse">
              It may have been sent. Save again here: it is sent only once. Do
              not reload or close this first.
            </p>
          )}
          {lost && !refusal(error) ? null : unconfirmed === undefined ? (
            <Refused error={error} />
          ) : (
            <p role="alert">{error?.message}</p>
          )}
          <button
            className="mb-button primary"
            type="submit"
            disabled={write.isPending || unread}
            onClick={(event) => {
              if (asked !== undefined && event.detail > 1)
                event.preventDefault();
            }}
          >
            {write.isPending
              ? "Saving"
              : unconfirmed !== undefined
                ? "Delete"
                : confirmed
                  ? `Confirm ${label}`
                  : hide
                    ? "Hide record"
                    : "Save"}
          </button>
        </form>
      )}
    </SideSheet>
  );
}

/** An answer that says nothing was done. */
function refusal(error: unknown) {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}
