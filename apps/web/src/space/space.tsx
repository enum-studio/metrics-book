import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Folder,
  MoreHorizontal,
  Pencil,
  X,
} from "lucide-react";
import { useId, useMemo, useRef, useState, type SubmitEvent } from "react";
import { ApiError } from "../api/client";
import { BLOCKS } from "../pages/blocks";
import { PinnedBlock } from "../pages/content";
import { pageQuery } from "../pages/data";
import { PageReadContext, pageReadQuery } from "../pages/page-read";
import {
  blockChoiceKeys,
  blockChoices,
  offeredBlockChoices,
  openFilters,
} from "../pages/filters";
import { usePageFilters } from "../pages/use-filters";
import { usePageViewer } from "../pages/viewer";
import { Popover } from "../shell/popover";
import { Loading } from "../shell/states";
import { useShownTheme } from "../shell/theme";
import {
  folderRows,
  refusalText,
  type SavedFolder,
  type SavedItem,
  useSavedActions,
} from "../saved/queries";
import { readable } from "../shell/text";
import { filterWords } from "./add-block";
import { KINDS, foldersIn, itemsIn } from "./order";
import { SPACE_TITLE } from "./title";
import { useFilterNameOf } from "../pages/value-names";
import "./space.css";

type Notice = (message: string, undo?: () => Promise<unknown>) => void;

/**
 * One section of the space: its heading and menu, its items in order (a block
 * drawn live, anything else as a card that links to it), then its
 * sub-sections. A heading level per depth, from h2.
 */
export function SpaceSection({
  folder,
  folders,
  items,
  depth,
  notice,
  heading = true,
}: {
  folder: SavedFolder | null;
  folders: readonly SavedFolder[];
  items: readonly SavedItem[];
  depth: number;
  notice: Notice;
  /** False when the screen's own title already names the section. */
  heading?: boolean;
}) {
  const id = folder?.id ?? null;
  const own = itemsIn(items, id);
  const kids = id === null ? [] : foldersIn(folders, id);
  const siblings = foldersIn(folders, folder?.parent_id ?? null);
  const Heading = depth === 0 ? "h2" : "h3";
  const name = folder?.name ?? "Not in a section";
  return (
    <section
      id={id === null ? "section-none" : `section-${id}`}
      aria-label={name}
      className="space-section"
      data-depth={depth}
    >
      {heading && (
        <div className="space-section-head">
          <Heading className="section-title space-section-title">
            {name}
          </Heading>
          {folder !== null && (
            <SectionMenu
              folder={folder}
              folders={folders}
              index={siblings.findIndex((one) => one.id === folder.id)}
              count={siblings.length}
              notice={notice}
            />
          )}
        </div>
      )}
      {own.length === 0 && kids.length === 0 ? (
        <p className="space-empty">
          Nothing here yet. Use Add to {SPACE_TITLE} on a block of a page, or
          Save on a page or report, and pick {name}.
        </p>
      ) : (
        own.length > 0 && (
          <ul className="space-items" aria-label={`In ${name}`}>
            {own.map((item, index) => (
              <SpaceItem
                key={`${item.kind}:${item.target}`}
                item={item}
                index={index}
                count={own.length}
                folders={folders}
                notice={notice}
              />
            ))}
          </ul>
        )
      )}
      {kids.map((kid) => (
        <SpaceSection
          key={kid.id}
          folder={kid}
          folders={folders}
          items={items}
          depth={depth + 1}
          notice={notice}
        />
      ))}
    </section>
  );
}

/** Rename, move up or down, or delete a section; deleting can be undone. */
function SectionMenu({
  folder,
  folders,
  index,
  count,
  notice,
}: {
  folder: SavedFolder;
  folders: readonly SavedFolder[];
  index: number;
  count: number;
  notice: Notice;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const field = useId();
  const { renameFolder, deleteFolder, restoreFolder, placeFolder } =
    useSavedActions();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(folder.name);
  const parent = folders.find((each) => each.id === folder.parent_id);
  const rename = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "" || trimmed === folder.name) return;
    renameFolder.mutate(
      { id: folder.id, name: trimmed },
      {
        onSuccess: () => {
          setOpen(false);
        },
      },
    );
  };
  const move = (to: number) => {
    placeFolder.mutate(
      { id: folder.id, index: to },
      {
        onSuccess: () => {
          setOpen(false);
        },
      },
    );
  };
  const remove = () => {
    deleteFolder.mutate(folder.id, {
      onSuccess: ({ undo }) => {
        setOpen(false);
        notice(`Deleted ${folder.name}`, () => restoreFolder.mutateAsync(undo));
      },
    });
  };
  const failed = renameFolder.error ?? deleteFolder.error ?? placeFolder.error;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="icon-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Options for ${folder.name}`}
        title="Rename, move or delete"
        onClick={() => {
          renameFolder.reset();
          deleteFolder.reset();
          placeFolder.reset();
          setName(folder.name);
          setOpen(!open);
        }}
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={folder.name}
        onClose={() => {
          setOpen(false);
        }}
      >
        <form className="sv-new" onSubmit={rename}>
          <label className="sr-only" htmlFor={field}>
            Section name
          </label>
          <input
            id={field}
            className="field"
            maxLength={60}
            autoComplete="off"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          <button type="submit" className="mb-button primary">
            Rename
          </button>
        </form>
        <button
          type="button"
          className="opt-row"
          disabled={index <= 0 || placeFolder.isPending}
          onClick={() => {
            move(index - 1);
          }}
        >
          <ArrowUp size={15} aria-hidden="true" />
          <span>Move up</span>
        </button>
        <button
          type="button"
          className="opt-row"
          disabled={index >= count - 1 || placeFolder.isPending}
          onClick={() => {
            move(index + 1);
          }}
        >
          <ArrowDown size={15} aria-hidden="true" />
          <span>Move down</span>
        </button>
        <button
          type="button"
          className="opt-row"
          disabled={deleteFolder.isPending}
          onClick={remove}
        >
          <X size={15} aria-hidden="true" />
          <span>
            Delete section
            <span className="sv-sub">
              Its {folder.count} items move to{" "}
              {parent?.name ?? "Not in a section"}
            </span>
          </span>
        </button>
        {failed !== null && (
          <p className="sv-note" role="alert">
            {refusalText(failed, "That could not be changed.")}
          </p>
        )}
      </Popover>
    </>
  );
}

/**
 * Remove, on the card of an item the person may no longer open: one press,
 * and no Undo, since it could not be added back.
 */
function RemoveItem({ item, notice }: { item: SavedItem; notice: Notice }) {
  const { unfile } = useSavedActions();
  return (
    <>
      {unfile.isError && (
        <span role="alert" className="sv-sub-line">
          {refusalText(unfile.error, "It could not be removed.")}
        </span>
      )}
      <button
        type="button"
        className="mb-button mt-1"
        aria-label={`Remove ${item.label}`}
        disabled={unfile.isPending}
        onClick={() => {
          unfile.mutate(
            { kind: item.kind, target: item.target },
            {
              onSuccess: () => {
                notice(`Removed ${item.label}`);
              },
            },
          );
        }}
      >
        Remove
      </button>
    </>
  );
}

/** Move up or down, rename, move to another section, or remove one item. */
function ItemMenu({
  item,
  index,
  count,
  folders,
  notice,
}: {
  item: SavedItem;
  index: number;
  count: number;
  folders: readonly SavedFolder[];
  notice: Notice;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const field = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(item.label);
  const { file, unfile, updateItem, addBlock } = useSavedActions();
  const ref = { kind: item.kind, target: item.target };
  const placed = folders.find((each) => each.id === item.folder_id);
  const close = () => {
    setOpen(false);
  };
  const rename = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === item.label) return;
    // An empty name gives back the resource's own label.
    updateItem.mutate(
      { ...ref, name: trimmed === "" ? null : trimmed },
      { onSuccess: close },
    );
  };
  const moveTo = (folder: SavedFolder | null) => {
    const before = item.folder_id;
    updateItem.mutate(
      { ...ref, folder_id: folder?.id ?? null },
      {
        onSuccess: () => {
          close();
          notice(
            `Moved ${item.label} to ${folder?.name ?? "Not in a section"}`,
            () => updateItem.mutateAsync({ ...ref, folder_id: before }),
          );
        },
      },
    );
  };
  const remove = () => {
    const before = item.folder_id;
    const { block } = item;
    unfile.mutate(ref, {
      onSuccess: () => {
        close();
        // What the person may no longer open cannot be added back.
        if (item.state !== "ok") {
          notice(`Removed ${item.label}`);
          return;
        }
        notice(
          `Removed ${item.label} from ${placed?.name ?? SPACE_TITLE}`,
          // A block's id goes with it: Undo adds it again, as it was.
          block !== null
            ? () =>
                addBlock.mutateAsync({
                  page: block.page,
                  place: block.place,
                  filters: block.filters,
                  folder: before,
                  name: item.name,
                })
            : () => file.mutateAsync({ ...ref, folder: before }),
        );
      },
    });
  };
  const failed = updateItem.error ?? unfile.error;
  const live = item.state === "ok";
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="icon-button sv-more"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Options for ${item.label}`}
        title="Move, rename or remove"
        onClick={() => {
          updateItem.reset();
          unfile.reset();
          setName(item.label);
          setOpen(!open);
        }}
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </button>
      <Popover anchor={anchor} open={open} title={item.label} onClose={close}>
        {live && (
          <form className="sv-new" onSubmit={rename}>
            <label className="sr-only" htmlFor={field}>
              Name
            </label>
            <input
              id={field}
              className="field"
              maxLength={60}
              autoComplete="off"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
            <button type="submit" className="mb-button primary">
              <Pencil size={14} aria-hidden="true" />
              Rename
            </button>
          </form>
        )}
        <button
          type="button"
          className="opt-row"
          disabled={index <= 0 || updateItem.isPending}
          onClick={() => {
            updateItem.mutate(
              { ...ref, index: index - 1 },
              { onSuccess: close },
            );
          }}
        >
          <ArrowUp size={15} aria-hidden="true" />
          <span>Move up</span>
        </button>
        <button
          type="button"
          className="opt-row"
          disabled={index >= count - 1 || updateItem.isPending}
          onClick={() => {
            updateItem.mutate(
              { ...ref, index: index + 1 },
              { onSuccess: close },
            );
          }}
        >
          <ArrowDown size={15} aria-hidden="true" />
          <span>Move down</span>
        </button>
        <p className="sv-head">Move to</p>
        {folderRows(folders).map(({ folder, depth }) => (
          <button
            key={folder.id}
            type="button"
            className="opt-row sv-opt"
            data-depth={depth}
            aria-pressed={item.folder_id === folder.id}
            onClick={() => {
              if (item.folder_id !== folder.id) moveTo(folder);
            }}
          >
            <Folder size={15} aria-hidden="true" />
            <span className="truncate">{folder.name}</span>
          </button>
        ))}
        {item.folder_id !== null && (
          <button
            type="button"
            className="opt-row sv-opt"
            onClick={() => {
              moveTo(null);
            }}
          >
            <Folder size={15} aria-hidden="true" />
            <span className="truncate">Not in a section</span>
          </button>
        )}
        <button type="button" className="opt-row" onClick={remove}>
          <X size={15} aria-hidden="true" />
          <span>Remove from {SPACE_TITLE}</span>
        </button>
        {failed !== null && (
          <p className="sv-note" role="alert">
            {refusalText(failed, "That could not be changed.")}
          </p>
        )}
      </Popover>
    </>
  );
}

/** One item of a section: a block drawn live, else a card that links to it. */
function SpaceItem(props: {
  item: SavedItem;
  index: number;
  count: number;
  folders: readonly SavedFolder[];
  notice: Notice;
}) {
  const { item } = props;
  const [kindLabel, Icon] = KINDS[item.kind];
  if (item.state !== "ok")
    return (
      <li className="space-item" data-kind={item.kind} data-unavailable>
        <div className="space-card-head">
          <span className="sv-ico">
            <AlertTriangle size={16} aria-hidden="true" />
          </span>
          <span className="sv-text">
            <strong>No longer available</strong>
            <span className="sv-sub-line">{item.label}</span>
            <RemoveItem item={item} notice={props.notice} />
          </span>
          <ItemMenu {...props} />
        </div>
      </li>
    );
  if (item.kind === "block" && item.block !== null)
    return (
      <li className="space-item" data-kind="block">
        <SpaceBlock {...props} block={item.block} />
      </li>
    );
  return (
    <li className="space-item" data-kind={item.kind}>
      <div className="space-card-head">
        <span className="sv-ico">
          <Icon size={16} aria-hidden="true" />
        </span>
        <span className="sv-text">
          {item.href === null ? (
            <span className="font-medium">{item.label}</span>
          ) : (
            <Link to={item.href} className="font-medium text-ink">
              {item.label}
            </Link>
          )}
          <span className="sv-sub-line">{kindLabel}</span>
        </span>
        <ItemMenu {...props} />
      </div>
    </li>
  );
}

/**
 * A block drawn on its own (spec Y2): the page's definition, then the page
 * read of this block alone, with the filters it keeps or the page's own. A
 * page the person can no longer open leaves the card empty of numbers: the
 * api already leaves such a block out of the space, and the read refuses it.
 */
function SpaceBlock({
  item,
  block,
  ...menu
}: {
  item: SavedItem;
  block: NonNullable<SavedItem["block"]>;
  index: number;
  count: number;
  folders: readonly SavedFolder[];
  notice: Notice;
}) {
  const page = useQuery(pageQuery(block.page));
  const theme = useShownTheme();
  const viewer = usePageViewer(true);
  const kept = useMemo(() => block.filters ?? {}, [block.filters]);
  const values = usePageFilters(kept, page.data?.filters);
  // The step or split the block was added with, under the name it has now.
  const choices = useMemo(() => {
    const [choice] = Object.values(blockChoices(kept));
    const sections = page.data?.sections ?? [];
    const key = blockChoiceKeys(sections)[block.place];
    const chosen =
      choice === undefined || key === undefined || values === undefined
        ? {}
        : offeredBlockChoices(sections, { [key]: choice }, values);
    return { chosen };
  }, [kept, block.place, page.data?.sections, values]);
  const own = useMemo(
    () => ({
      ...Object.fromEntries(
        Object.entries(kept).filter(([name]) =>
          (page.data?.filters ?? []).includes(name),
        ),
      ),
      ...choices.chosen,
    }),
    [kept, page.data?.filters, choices],
  );
  // Added before the page came to need a filter, the block has no value for it.
  const [open] = openFilters(page.data?.filter_definitions ?? [], own);
  const nameOf = useFilterNameOf();
  const places = useMemo(() => [block.place], [block.place]);
  const read = pageReadQuery(
    block.page,
    own,
    null,
    viewer ?? null,
    "interactive",
    places,
  );
  useQuery({
    ...read,
    notifyOnChangeProps: [],
    ...(!(
      page.data !== undefined &&
      values !== undefined &&
      viewer !== undefined &&
      open === undefined
    ) && { enabled: false }),
  });
  const refused =
    page.error instanceof ApiError &&
    (page.error.status === 403 || page.error.status === 404);
  if (refused) return null;
  return (
    <article className="space-block" aria-label={item.label}>
      <div className="space-card-head">
        <span className="sv-text">
          {item.href === null ? (
            <span className="font-medium">{item.label}</span>
          ) : (
            <Link to={item.href} className="font-medium text-ink">
              {item.label}
            </Link>
          )}
          <span className="sv-sub-line">
            {page.data?.title ?? block.page}
            {" · "}
            {filterWords(own, nameOf) || "The page's filters"}
          </span>
        </span>
        <ItemMenu item={item} {...menu} />
      </div>
      <div className="space-block-body">
        {page.data === undefined || values === undefined ? (
          <Loading what={item.label} />
        ) : open !== undefined ? (
          <p className="text-ink-secondary">
            The page now needs a {readable(open.name).toLowerCase()}. Choose one
            there and add this again.
          </p>
        ) : (
          <PageReadContext.Provider value={read}>
            <PinnedBlock
              page={page.data}
              place={block.place}
              filters={values}
              theme={theme}
              blocks={BLOCKS}
              choices={choices}
            />
          </PageReadContext.Provider>
        )}
      </div>
    </article>
  );
}
