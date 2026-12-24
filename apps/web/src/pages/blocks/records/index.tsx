import { useState } from "react";
import { usePageViewer, type SignedInPageViewer } from "../../viewer";
import { NothingDrawn } from "../../../shell/states";
import { BlockEmpty } from "../state";
import { RecordList } from "./list";
import type { BlockProps } from "../types";
import { ActionDrawer } from "./action-drawer";
import { type Action, type RecordEntry, usePageDefinition } from "./data";
import { useStartActions } from "./start-actions";

export default function Records({ inputs, parameter }: BlockProps) {
  const type = typeof inputs.type === "string" ? inputs.type : "";
  const page = usePageDefinition();
  const viewer = usePageViewer(true);
  const [action, setAction] = useState<{
    definition: Action;
    record?: RecordEntry;
    hide?: boolean;
    viewer: SignedInPageViewer;
  } | null>(null);
  const actions =
    page?.actions?.filter(
      (entry) => "records" in entry.target && entry.target.records === type,
    ) ?? [];
  const starts = useStartActions({
    names: inputs.actions,
    actions: page?.actions,
  });
  if (viewer == null || viewer === "anonymous") return <NothingDrawn />;
  if (parameter === null || type === "")
    return (
      <div className="space-y-4">
        {starts.buttons && (
          <div className="flex flex-wrap justify-end gap-2">
            {starts.buttons}
          </div>
        )}
        <BlockEmpty>Choose an entity to read its records.</BlockEmpty>
        {starts.panel}
      </div>
    );
  return (
    <div className="space-y-4">
      {(actions.length > 0 || starts.buttons) && (
        <div className="flex flex-wrap gap-2">
          {actions.map((entry) => (
            <button
              key={entry.name}
              className="mb-button"
              onClick={() => {
                setAction({ definition: entry, viewer });
              }}
            >
              {entry.label}
            </button>
          ))}
          {starts.buttons && (
            <div className="ml-auto flex min-w-0 flex-wrap justify-end gap-2">
              {starts.buttons}
            </div>
          )}
        </div>
      )}
      {starts.panel}
      <RecordList
        viewer={viewer}
        type={type}
        entityKey={parameter.value}
        history={inputs.history === true}
        actions={actions}
        change={(definition, record, hide) => {
          setAction({ definition, record, hide, viewer });
        }}
      />
      {action !== null && action.viewer === viewer && (
        <ActionDrawer
          viewer={viewer}
          action={action.definition}
          record={action.record}
          hide={action.hide}
          entityKey={parameter.value}
          close={() => {
            setAction(null);
          }}
        />
      )}
    </div>
  );
}
