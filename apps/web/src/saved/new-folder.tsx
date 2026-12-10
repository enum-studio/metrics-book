import { useNavigate } from "@tanstack/react-router";
import { FolderPlus, type LucideIcon } from "lucide-react";
import { useId, useRef, useState, type SubmitEvent } from "react";
import { Popover } from "../shell/popover";
import {
  FOLDER_DEPTH,
  folderPath,
  refusalText,
  type SavedFolder,
  useSavedActions,
} from "./queries";

/** A form in a popover that makes a folder, in `parent` or at the top. */
export function NewFolder({
  parent,
  folders,
  label,
  className = "mb-button",
  icon: Icon = FolderPlus,
}: {
  parent: SavedFolder | null;
  folders: readonly SavedFolder[];
  label: string;
  className?: string;
  icon?: LucideIcon;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const field = useId();
  const navigate = useNavigate();
  const { createFolder } = useSavedActions();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const deep =
    parent !== null && folderPath(folders, parent.id).length >= FOLDER_DEPTH;
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") return;
    createFolder.mutate(
      { name: trimmed, parent: parent?.id ?? null },
      {
        onSuccess: (made) => {
          setOpen(false);
          setName("");
          void navigate({ to: "/saved", search: { folder: made.id } });
        },
      },
    );
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={className}
        disabled={deep}
        title={deep ? "Folders go three deep" : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          createFolder.reset();
          setOpen(!open);
        }}
      >
        <Icon size={14} aria-hidden="true" />
        {label}
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={parent ? `New section in ${parent.name}` : "New section"}
        onClose={() => {
          setOpen(false);
        }}
      >
        <form className="sv-new" onSubmit={submit}>
          <label className="sr-only" htmlFor={field}>
            Section name
          </label>
          <input
            id={field}
            className="field"
            placeholder="Section name"
            maxLength={60}
            autoComplete="off"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          <button
            type="submit"
            className="mb-button primary"
            disabled={name.trim() === "" || createFolder.isPending}
          >
            Create
          </button>
        </form>
        {createFolder.error !== null && (
          <p className="sv-note" role="alert">
            {refusalText(createFolder.error, "The section could not be made.")}
          </p>
        )}
        <p className="sv-note">Sections go three deep. Only you see them.</p>
      </Popover>
    </>
  );
}
