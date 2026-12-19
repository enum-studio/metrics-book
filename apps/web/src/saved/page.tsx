import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { AlertTriangle, EyeOff, House } from "lucide-react";
import { ApiError } from "../api/client";
import { EmptyState, ErrorState, Loading, RefusalState } from "../shell/states";
import { foldersIn, itemsIn } from "../space/order";
import { SpaceSection } from "../space/space";
import { SPACE_TITLE } from "../space/title";
import {
  pinsQuery,
  refusalText,
  savedQuery,
  useSavedActions,
  type Pin,
} from "./queries";
import { NewFolder } from "./new-folder";
import { useUndoNotice } from "./undo";
import "./saved.css";

const route = getRouteApi("/shell/notree/saved");

/**
 * Your space (docs/specs/2026-12-10-your-space.md, Y5): the person's own
 * sections, each a top-level saved folder, with their items in order and
 * their sub-sections, then what sits in no section. `folder` in the address
 * opens one section alone; `pinned` lists what is on the home.
 */
export default function SavedPage() {
  const cur = route.useSearch().folder ?? "all";
  const saved = useQuery(savedQuery);
  const pins = useQuery({ ...pinsQuery, enabled: cur === "pinned" });
  const notice = useUndoNotice();
  const refused = saved.error ?? (cur === "pinned" ? pins.error : null);
  if (refused instanceof ApiError && refused.status === 403)
    return <RefusalState error={refused} />;
  if (refused !== null)
    return (
      <ErrorState
        error={refused}
        retry={() => {
          void saved.refetch();
          if (cur === "pinned") void pins.refetch();
        }}
      />
    );
  if (saved.data === undefined) return <Loading what={SPACE_TITLE} />;
  const { folders, items } = saved.data;

  if (cur === "pinned") {
    const pinned = (pins.data?.items ?? []).filter(
      (pin) => pin.kind !== "view",
    );
    return (
      <>
        <h1 className="page-title">Pinned</h1>
        <p className="page-note">
          These sit on your home, in this order. Reorder them there.
        </p>
        <div className="mt-4 min-w-0">
          {pins.data === undefined ? (
            <Loading what="your pins" />
          ) : pinned.length === 0 ? (
            <EmptyState title="Nothing pinned yet">
              Press P on a metric, a page or a dataset to pin it to your home.
            </EmptyState>
          ) : (
            <ul className="sv-list" aria-label="Pinned">
              {pinned.map((pin) => (
                <li key={`${pin.kind}:${pin.target}`} className="sv-row">
                  <span className="sv-ico">
                    {pin.state === "ok" ? (
                      <House size={16} aria-hidden="true" />
                    ) : pin.state === "hidden" ? (
                      <EyeOff size={16} aria-hidden="true" />
                    ) : (
                      <AlertTriangle size={16} aria-hidden="true" />
                    )}
                  </span>
                  <span className="sv-text">
                    {pin.href === null ? (
                      <span className="font-medium">{pin.label}</span>
                    ) : (
                      <Link to={pin.href} className="font-medium text-ink">
                        {pin.label}
                      </Link>
                    )}
                    <span className="sv-sub-line">
                      {pin.state === "ok"
                        ? pin.kind
                        : pin.state === "hidden"
                          ? "Hidden for you"
                          : "No longer available"}
                    </span>
                  </span>
                  {pin.state !== "ok" && (
                    <RemovePin pin={pin} notice={notice.show} />
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        {notice.element}
      </>
    );
  }

  const folder = folders.find((each) => each.id === cur);
  if (cur !== "all" && folder === undefined)
    return (
      <>
        <h1 className="page-title">Section not found</h1>
        <p className="page-note">That section was deleted or moved.</p>
        <Link to="/saved" className="mb-button mt-4">
          Open {SPACE_TITLE}
        </Link>
      </>
    );
  if (folder !== undefined)
    return (
      <>
        <p className="page-note">
          <Link to="/saved">{SPACE_TITLE}</Link>
        </p>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h1 className="page-title wrap-anywhere">{folder.name}</h1>
          <NewFolder
            parent={folder}
            folders={folders}
            label="New section inside"
          />
        </div>
        <div className="mt-4 min-w-0">
          <SpaceSection
            folder={folder}
            folders={folders}
            items={items}
            depth={0}
            notice={notice.show}
            heading={false}
          />
        </div>
        {notice.element}
      </>
    );

  const sections = foldersIn(folders, null);
  const loose = itemsIn(items, null);
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h1 className="page-title">{SPACE_TITLE}</h1>
        <NewFolder
          parent={null}
          folders={folders}
          label="New section"
          className="mb-button primary"
        />
      </div>
      <div className="mt-6 min-w-0">
        {sections.length === 0 && loose.length === 0 ? (
          <EmptyState title="Make your first section">
            Name a section, such as Monday morning. Then use Add to{" "}
            {SPACE_TITLE} on any block of a page, or Save on a page or report,
            to put it there.
          </EmptyState>
        ) : (
          <div className="space-sections">
            {sections.map((section) => (
              <SpaceSection
                key={section.id}
                folder={section}
                folders={folders}
                items={items}
                depth={0}
                notice={notice.show}
              />
            ))}
            {loose.length > 0 && (
              <SpaceSection
                folder={null}
                folders={folders}
                items={items}
                depth={0}
                notice={notice.show}
              />
            )}
          </div>
        )}
      </div>
      {notice.element}
    </>
  );
}

/**
 * Remove, on a pin the person may no longer open: one press, and no Undo,
 * since it could not be pinned back.
 */
function RemovePin({
  pin,
  notice,
}: {
  pin: Pin;
  notice: (message: string) => void;
}) {
  const { unpin } = useSavedActions();
  return (
    <>
      {unpin.isError && (
        <span role="alert" className="sv-sub-line">
          {refusalText(unpin.error, "The pin could not be removed.")}
        </span>
      )}
      <button
        type="button"
        className="mb-button"
        aria-label={`Remove ${pin.label}`}
        disabled={unpin.isPending}
        onClick={() => {
          unpin.mutate(pin, {
            onSuccess: () => {
              notice(`Removed ${pin.label}`);
            },
          });
        }}
      >
        Remove
      </button>
    </>
  );
}
