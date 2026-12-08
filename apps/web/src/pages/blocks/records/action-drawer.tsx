import { Select } from "../../../shell/page";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiError, read } from "../../../api/client";
import { SideSheet } from "../../../shell/side-sheet";
import { sentence } from "../../../shell/text";
import { Refused } from "../../../admin/ui";
import type { Action, RecordEntry } from "./data";
import { ActionSendStatus } from "../table/action-send";
import { RecordList } from "./list";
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
      const fields: Record<string, string | number | boolean> = {};
      for (const field of action.fields) {
        const value = data.get(field.name);
        if (field.type === "bool") fields[field.name] = data.has(field.name);
        else if (typeof value === "string" && value !== "")
          fields[field.name] = field.type === "number" ? Number(value) : value;
      }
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
              <label key={field.name} className="flex flex-col gap-1">
                <span>{sentence(field.name)}</span>
                {field.type === "choice" ? (
                  <Select
                    name={field.name}
                    required={field.required}
                    defaultValue={
                      typeof record?.fields[field.name] === "string"
                        ? String(record.fields[field.name])
                        : ""
                    }
                  >
                    <option value="">Choose</option>
                    {field.options?.map((option) => (
                      <option key={option} value={option}>
                        {sentence(option)}
                      </option>
                    ))}
                  </Select>
                ) : (
                  <input
                    className="field"
                    name={field.name}
                    defaultChecked={
                      field.type === "bool"
                        ? record?.fields[field.name] === true
                        : undefined
                    }
                    defaultValue={
                      field.type === "bool"
                        ? undefined
                        : typeof record?.fields[field.name] === "string" ||
                            typeof record?.fields[field.name] === "number"
                          ? String(record.fields[field.name])
                          : ""
                    }
                    type={
                      field.type === "bool"
                        ? "checkbox"
                        : field.type === "person"
                          ? "text"
                          : field.type
                    }
                    required={
                      field.type === "bool" ? undefined : field.required
                    }
                    maxLength={field.type === "text" ? field.max : undefined}
                    min={field.type === "number" ? field.min : undefined}
                    max={field.type === "number" ? field.max : undefined}
                    step={field.type === "number" ? "any" : undefined}
                  />
                )}
                {field.type === "person" && (
                  <small className="text-ink-secondary">
                    Use the person's sign-in ID.
                  </small>
                )}
                {error instanceof ApiError &&
                  error.detail?.field === field.name && (
                    <span role="alert" className="text-worse">
                      {error.message} {error.detail.suggestion}
                    </span>
                  )}
              </label>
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
