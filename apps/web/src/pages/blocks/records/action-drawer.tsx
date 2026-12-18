import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, read } from "../../../api/client";
import { SideSheet } from "../../../shell/side-sheet";
import { Refused } from "../../../admin/ui";
import type { Action, RecordEntry } from "./data";
import { ActionSendStatus } from "../table/action-send";
import { RecordList } from "./list";
import { ActionField, fieldValues } from "./action-field";

import type { SignedInPageViewer } from "../../viewer";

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
  const label = hide
    ? "Hide record"
    : record === undefined
      ? action.label
      : "Edit record";
  const write = useMutation({
    mutationFn: (data: FormData) => {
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
            record === undefined
              ? { entity_key: entityKey, fields }
              : { record_id: record.id, fields },
        }),
      );
    },
    onSuccess: async (result) => {
      if (result.status === "done")
        await Promise.all([
          client.invalidateQueries({ queryKey: ["pages", "records"] }),
          client.invalidateQueries({ queryKey: ["pages", "custom-data"] }),
        ]);
    },
  });
  const error = write.error;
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
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if ((hide || action.confirm === true) && !confirmed)
              setConfirmed(true);
            else write.mutate(new FormData(event.currentTarget));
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
          <Refused error={error} />
          <button
            className="mb-button primary"
            type="submit"
            disabled={write.isPending}
          >
            {write.isPending
              ? "Saving"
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
