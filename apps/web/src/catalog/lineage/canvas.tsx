import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import {
  Background,
  BackgroundVariant,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useStore,
  type Viewport,
} from "@xyflow/react";
import {
  ArrowRight,
  BookOpen,
  Columns3,
  Copy,
  Minus,
  Plus,
  Route,
  Table2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { announce, copyText } from "../../shell/command-menu";
import {
  useContextMenu,
  type MenuContent,
  type MenuItem,
} from "../../shell/context-menu";
import { Popover } from "../../shell/popover";
import { sentence } from "../../shell/text";
import type { LineageState } from "../../url-state";
import { BoardContext, LinesContext, displayName, type Board } from "./board";
import { NodeCard } from "./card";
import {
  nodeColumnsQuery,
  rowsRefused,
  rowsTarget,
  stepColumns,
  type RowsTarget,
} from "./detail";
import { LineageEdge, type StepEdge } from "./edge";
import { layout, pathTo, type Graph, type LineageNode } from "./graph";
import { hasFullPage, useOpenFullPage } from "./inspect";
import { DockedPreview, RowsSheet } from "./preview";

const NODE_TYPES = { lineage: NodeCard };
const PRO_OPTIONS = { hideAttribution: true };
const EDGE_TYPES = { step: LineageEdge };

/**
 * The lowest scale Fit picks: card text (14px) stays above 8.5px. A board too
 * wide for it is parked with the root in view and panned.
 */
export const FIT_FLOOR = 0.62;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.6;
const ZOOM_STEP = 1.2;
const INSET = 24;
/** Where a drawing starts before its first Fit. */
const START = { x: INSET, y: INSET, zoom: 1 };

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const motion = () => (reducedMotion() ? 0 : 200);
/**
 * Above this many lines the dots start still. Each dot is two SMIL
 * animations the page's main thread runs every frame: 610 lines on a board
 * without a GPU kept it busy for good. A person can still turn them on.
 */
const FLOW_MAX_EDGES = 40;

/** A step's label: what the line does, in words. */
export function stepLabel(edgeType: string) {
  switch (edgeType) {
    case "pass_through":
      return "Passed through";
    case "rename":
      return "Renamed";
    case "transformation":
      return "Transformed";
    case "more_upstream":
      return "";
    default:
      return sentence(edgeType);
  }
}

/**
 * Where Fit puts a board: the largest scale up to 100% that shows all of it,
 * never below `FIT_FLOOR`. A board wider or taller than that is parked with
 * the root's centre at `anchor` of the pane and clamped to its edges.
 */
export function fitViewport(
  pane: { width: number; height: number },
  board: { width: number; height: number },
  root: { x: number; y: number } | undefined,
  anchor = 0.5,
): Viewport {
  const zoom = Math.max(
    FIT_FLOOR,
    Math.min(
      1,
      (pane.width - 2 * INSET) / Math.max(1, board.width),
      (pane.height - 2 * INSET) / Math.max(1, board.height),
    ),
  );
  const place = (size: number, span: number, centre: number | undefined) => {
    const drawn = span * zoom;
    if (drawn + 2 * INSET <= size || centre === undefined)
      return Math.max(INSET, (size - drawn) / 2);
    return Math.min(
      INSET,
      Math.max(size - drawn - INSET, size * anchor - centre * zoom),
    );
  };
  return {
    zoom,
    x: place(pane.width, board.width, root?.x),
    y: place(pane.height, board.height, root?.y),
  };
}

function ZoomBar({ onFit }: { onFit: () => void }) {
  const flow = useReactFlow();
  const zoom = useStore((state) => state.transform[2]);
  return (
    <Panel position="bottom-left" className="lineage-zoom">
      <div role="group" aria-label="Zoom">
        <button
          type="button"
          className="icon-button"
          aria-label="Zoom out"
          title="Zoom out"
          disabled={zoom <= MIN_ZOOM + 0.001}
          onClick={() => {
            void flow.zoomTo(Math.max(MIN_ZOOM, zoom / ZOOM_STEP), {
              duration: motion(),
            });
          }}
        >
          <Minus size={15} aria-hidden="true" />
        </button>
        <span className="lineage-zoom-pct" aria-live="polite">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          className="icon-button"
          aria-label="Zoom in"
          title="Zoom in"
          disabled={zoom >= MAX_ZOOM - 0.001}
          onClick={() => {
            void flow.zoomTo(Math.min(MAX_ZOOM, zoom * ZOOM_STEP), {
              duration: motion(),
            });
          }}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
        <button type="button" className="mb-button lineage-fit" onClick={onFit}>
          Fit
        </button>
      </div>
    </Panel>
  );
}

function Legend({ columns }: { columns: boolean }) {
  const row = (swatch: ReactNode, text: ReactNode) => (
    <li>
      <svg width="44" height="14" aria-hidden="true">
        {swatch}
      </svg>
      <span>{text}</span>
    </li>
  );
  return (
    <ul className="lineage-legend">
      <li>
        <span className="lineage-legend-card" aria-hidden="true" />
        <span>
          <strong>The outlined card</strong> is the one this page is about.
        </span>
      </li>
      {row(
        <path className="lineage-legend-lit" d="M4 7H40" />,
        <>
          <strong>The traced path</strong> runs from the card you picked to the
          outlined one. Everything off it fades.
        </>,
      )}
      {row(
        <>
          <path className="lineage-legend-line" d="M4 7H40" />
          <circle className="lineage-legend-bead" cx="14" cy="7" r="3" />
          <circle className="lineage-legend-bead" cx="30" cy="7" r="3" />
        </>,
        <>
          <strong>Dots</strong> move the way data moves. Still stops them.
        </>,
      )}
      {columns && (
        <>
          {row(
            <path className="lineage-legend-line" d="M4 7H40" />,
            <>
              <strong>Thin</strong>: the column passes through as it is.
            </>,
          )}
          {row(
            <path
              className="lineage-legend-line lineage-legend-dashed"
              d="M4 7H40"
            />,
            <>
              <strong>Dashed</strong>: the column is renamed.
            </>,
          )}
          {row(
            <path
              className="lineage-legend-line lineage-legend-bold"
              d="M4 7H40"
            />,
            <>
              <strong>Bold</strong>: the column is transformed.
            </>,
          )}
        </>
      )}
      <li>
        <span aria-hidden="true" className="lineage-legend-label">
          Reads
        </span>
        <span>
          <strong>A line&apos;s label</strong> shows on hover or focus. Open it
          for the columns that step reads.
        </span>
      </li>
      <li>
        <span aria-hidden="true" className="lineage-legend-label">
          ⋯
        </span>
        <span>
          <strong>Right-click</strong> a card or a line, press and hold it, or
          press Shift+F10, for more.
        </span>
      </li>
    </ul>
  );
}

function StepBody({
  from,
  to,
  level,
  edgeType,
  onTrace,
}: {
  from: LineageNode;
  to: LineageNode;
  level: LineageState["level"];
  edgeType: string;
  onTrace: () => void;
}) {
  const table = level === "models";
  const detail = useQuery({ ...nodeColumnsQuery(to.id), enabled: table });
  const columns = stepColumns(detail.data, from);
  return (
    <div className="lineage-step">
      <p>
        <strong>{displayName(from)}</strong>
        <ArrowRight aria-hidden="true" size={13} />
        <strong>{displayName(to)}</strong>
      </p>
      {!table ? (
        <p className="lineage-pv-note">{stepLabel(edgeType)}.</p>
      ) : detail.isPending ? (
        <p className="lineage-pv-note" data-loading="">
          Loading columns…
        </p>
      ) : detail.isError ? (
        <p className="lineage-pv-note">The columns could not be loaded.</p>
      ) : columns.length === 0 ? (
        <p className="lineage-pv-note">
          No column-level lineage is published for this step.
        </p>
      ) : (
        <>
          <p className="lineage-pv-note">
            Reads {columns.length} {columns.length === 1 ? "column" : "columns"}
          </p>
          <ul className="lineage-pv-cols" aria-label="Columns it reads">
            {columns.map((column) => (
              <li key={column.from}>
                <code
                  title={
                    column.into.length === 1 && column.into[0] === column.from
                      ? undefined
                      : `Becomes ${column.into.join(", ")}`
                  }
                >
                  {column.from}
                </code>
              </li>
            ))}
          </ul>
        </>
      )}
      <button type="button" className="mb-button" onClick={onTrace}>
        <Route aria-hidden="true" size={14} />
        Trace {displayName(from)}
      </button>
    </div>
  );
}

function Board({
  graph,
  root,
  state,
  expand,
  compact,
}: {
  graph: Graph;
  root: string;
  state: LineageState;
  expand?: () => void;
  compact: boolean;
}) {
  const flow = useReactFlow();
  const client = useQueryClient();
  const openFullPage = useOpenFullPage();
  const page = useParams({ strict: false });
  const previewId = useId();
  const pane = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLElement>(null);
  const menu = useContextMenu();
  const [vertical, setVertical] = useState(false);
  const [picked, setPicked] = useState<string>();
  const [peek, setPeek] = useState<string>();
  const [hover, setHover] = useState<string>();
  const [flowChoice, setFlowChoice] = useState<boolean>();
  const [rows, setRows] = useState<{ target: RowsTarget; node: LineageNode }>();
  const [step, setStep] = useState<string>();
  const [legend, setLegend] = useState(false);
  const stepAnchor = useRef<HTMLElement | null>(null);
  const legendAnchor = useRef<HTMLButtonElement>(null);

  const more = compact
    ? graph.nodes.find((node) => node.id === "more-upstream")
    : undefined;
  const drawing = useMemo(() => {
    const visible = more
      ? {
          ...graph,
          nodes: graph.nodes.filter((node) => node.id !== more.id),
          edges: graph.edges.filter((edge) => edge.parent_id !== more.id),
        }
      : graph;
    return layout(visible, root, state.level, compact, vertical);
  }, [graph, more, root, state.level, compact, vertical]);
  const flowing =
    flowChoice ?? (!reducedMotion() && drawing.edges.length <= FLOW_MAX_EDGES);
  const byId = useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node])),
    [graph.nodes],
  );
  const roots = useMemo(
    () => drawing.nodes.filter((node) => node.data.root).map((node) => node.id),
    [drawing.nodes],
  );
  const path = useMemo(
    () =>
      picked === undefined ? undefined : pathTo(graph.edges, roots, picked),
    [graph.edges, roots, picked],
  );
  const rootNode = byId.get(roots[0] ?? root);
  const traceLabel =
    rootNode?.node_kind === "metric"
      ? "Trace path to the metric"
      : `Trace path to ${rootNode ? displayName(rootNode) : "the root"}`;

  // React Flow keeps measured dimensions by node identity: keep the data
  // stable and change only the classes.
  const nodes = useMemo(
    () =>
      drawing.nodes.map((n) => ({
        ...n,
        data: { ...n.data, expand },
        className: [
          path?.has(n.id) && "lineage-lit",
          path && !path.has(n.id) && "lineage-dim",
          (peek === n.id || picked === n.id) && "lineage-picked",
        ]
          .filter(Boolean)
          .join(" "),
      })),
    [drawing.nodes, expand, path, peek, picked],
  );
  const edges = useMemo(
    () =>
      drawing.edges.map((e): StepEdge => ({
        ...e,
        type: "step",
        data: {
          label: stepLabel(e.data.edgeType),
          edgeType: e.data.edgeType,
        },
        className: `${e.className} ${path?.has(e.source) && path.has(e.target) ? "lineage-lit" : ""} ${path && !(path.has(e.source) && path.has(e.target)) ? "lineage-dim" : ""}`,
      })),
    [drawing.edges, path],
  );
  const edgeById = useMemo(
    () => new Map(drawing.edges.map((edge) => [edge.id, edge])),
    [drawing.edges],
  );
  // React Flow starts afresh when the drawn nodes or the level change.
  const drawKey = useMemo(
    () => JSON.stringify([root, graph.nodes.map((n) => n.id), state.level]),
    [root, graph.nodes, state.level],
  );

  /* ---------- Zooming at the pointer ---------- */

  // A trackpad pinch arrives as Ctrl with small wheel steps, a mouse with Ctrl
  // or Cmd as steps of about 100. React Flow treats both as a pinch, which
  // makes one mouse tick jump from 62% to 160%; this scales each by its kind.
  useEffect(() => {
    const element = pane.current;
    if (element === null) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
      const pinch = event.ctrlKey && !event.metaKey && Math.abs(delta) < 50;
      const { x, y, zoom } = flow.getViewport();
      const next = Math.min(
        MAX_ZOOM,
        Math.max(MIN_ZOOM, zoom * Math.exp(-delta * (pinch ? 0.01 : 0.0022))),
      );
      const box = element.getBoundingClientRect();
      const px = event.clientX - box.left,
        py = event.clientY - box.top;
      void flow.setViewport({
        zoom: next,
        x: px - (px - x) * (next / zoom),
        y: py - (py - y) * (next / zoom),
      });
    };
    element.addEventListener("wheel", wheel, { capture: true, passive: false });
    return () => {
      element.removeEventListener("wheel", wheel, { capture: true });
    };
  }, [flow]);

  /* ---------- Fitting and keeping cards in view ---------- */

  const fit = useCallback(
    (duration = 0) => {
      const element = pane.current;
      if (element === null) return;
      const focus = drawing.nodes.find((node) => node.data.root);
      const hasDownstream = graph.edges.some(
        (edge) => edge.parent_id === focus?.id,
      );
      void flow.setViewport(
        fitViewport(
          { width: element.clientWidth, height: element.clientHeight },
          { width: drawing.width, height: drawing.height },
          focus && {
            x: focus.position.x + drawing.rootWidth / 2,
            y: focus.position.y + drawing.nodeHeight / 2,
          },
          hasDownstream || vertical ? 0.5 : 0.62,
        ),
        { duration },
      );
    },
    [drawing, flow, graph.edges, vertical],
  );
  useLayoutEffect(() => {
    const element = pane.current;
    if (element === null) return;
    let width = element.clientWidth,
      height = element.clientHeight;
    setVertical(compact && width < 480);
    fit();
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width && element.clientHeight === height)
        return;
      width = element.clientWidth;
      height = element.clientHeight;
      setVertical(compact && width < 480);
      // A resize while the pointer is on the canvas is the person's own
      // doing, such as a sidebar; it leaves where they were looking.
      if (!element.matches(":hover")) fit();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [fit, compact]);

  /** Pans so a card sits inside the pane and clear of the docked preview. */
  const reveal = useCallback(
    (id: string) => {
      const element = pane.current;
      const card = element?.querySelector(
        `.react-flow__node[data-id="${CSS.escape(id)}"]`,
      );
      if (!element || !card) return;
      const box = element.getBoundingClientRect(),
        at = card.getBoundingClientRect(),
        dock = preview.current?.getBoundingClientRect();
      const sheet = dock !== undefined && dock.width > box.width - 48;
      const right = dock && !sheet ? dock.left - 16 : box.right - 16;
      const bottom = dock && sheet ? dock.top - 16 : box.bottom - 16;
      const left = box.left + 16,
        top = box.top + 16;
      let dx = 0,
        dy = 0;
      if (at.width > right - left)
        dx = (left + right) / 2 - (at.left + at.right) / 2;
      else if (at.left < left) dx = left - at.left;
      else if (at.right > right) dx = right - at.right;
      if (at.height > bottom - top) dy = top - at.top;
      else if (at.top < top) dy = top - at.top;
      else if (at.bottom > bottom) dy = bottom - at.bottom;
      if (dx === 0 && dy === 0) return;
      const { x, y, zoom } = flow.getViewport();
      void flow.setViewport(
        { x: x + dx, y: y + dy, zoom },
        { duration: motion() },
      );
    },
    [flow],
  );
  useLayoutEffect(() => {
    if (peek === undefined) return;
    const frame = requestAnimationFrame(() => {
      reveal(peek);
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [peek, reveal]);

  /* ---------- Picking, previewing and closing ---------- */

  const focusCard = useCallback((id: string) => {
    pane.current
      ?.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${CSS.escape(id)}"] .lineage-card a`,
      )
      ?.focus({ preventScroll: true });
  }, []);
  const closePreview = useCallback(() => {
    const back = peek;
    setPeek(undefined);
    setPicked(undefined);
    if (back !== undefined) focusCard(back);
  }, [peek, focusCard]);
  const pick = useCallback(
    (id: string) => {
      if (peek === id) {
        setPeek(undefined);
        setPicked(undefined);
        return;
      }
      setPeek(id);
      setPicked(id);
    },
    [peek],
  );
  const traceOnly = useCallback(
    (id: string) => {
      setPicked(id);
      setPeek((open) => (open === undefined ? open : id));
      const node = byId.get(id);
      if (node) announce(`Tracing ${displayName(node)}`);
      focusCard(id);
    },
    [byId, focusCard],
  );
  const clear = useCallback(() => {
    const back = peek ?? picked;
    setPeek(undefined);
    setPicked(undefined);
    if (back !== undefined) focusCard(back);
  }, [peek, picked, focusCard]);

  useEffect(() => {
    if (peek === undefined) return;
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        menu.open ||
        document.querySelector("dialog[open]") !== null ||
        document.querySelector(".pop[data-panel]") !== null
      )
        return;
      event.preventDefault();
      closePreview();
    };
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("keydown", escape);
    };
  }, [peek, closePreview, menu.open]);

  // A picked or previewed node, or an opened or hovered line, can leave the
  // graph when it is redrawn (a refetch, another level, "more upstream"):
  // drop them, so nothing stays dimmed with no Clear, and put focus on the
  // root's card when it was in the canvas and the redraw took it away.
  const hadFocus = useRef(false);
  const canvas = useRef<HTMLDivElement>(null);
  const focusFrame = useRef(0);
  const restoreFocus = useCallback(() => {
    const active = document.activeElement;
    if (
      hadFocus.current &&
      (active === null || active === document.body || !active.isConnected)
    ) {
      cancelAnimationFrame(focusFrame.current);
      focusFrame.current = requestAnimationFrame(() => {
        const first = roots[0];
        if (first !== undefined) focusCard(first);
      });
    }
  }, [roots, focusCard]);
  useEffect(() => {
    // A press anywhere else on the page takes the reader out of the canvas,
    // even where focus has nowhere to go (blank page), so a later redraw
    // leaves focus alone.
    const away = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !canvas.current?.contains(event.target)
      )
        hadFocus.current = false;
    };
    document.addEventListener("pointerdown", away, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      cancelAnimationFrame(focusFrame.current);
    };
  }, []);
  // A redraw replaces every line's label, so an open line's popover would
  // point at a removed one: close it, even when its edge is drawn again.
  useLayoutEffect(() => {
    setStep(undefined);
  }, [drawKey]);
  useEffect(() => {
    const gone =
      (picked !== undefined && !byId.has(picked)) ||
      (peek !== undefined && !byId.has(peek));
    if (gone) {
      setPicked(undefined);
      setPeek(undefined);
    }
    if (step !== undefined && !edgeById.has(step)) setStep(undefined);
    if (hover !== undefined && !edgeById.has(hover)) setHover(undefined);
    if (gone) restoreFocus();
  }, [byId, edgeById, picked, peek, step, hover, restoreFocus]);

  /* ---------- Menus ---------- */

  const openRows = useCallback((target: RowsTarget, node: LineageNode) => {
    setRows({ target, node });
  }, []);
  const rowsItem = useCallback(
    (node: LineageNode, label: string): MenuItem[] => {
      const target = rowsTarget(node);
      return target && !rowsRefused(client, target)
        ? [
            {
              key: "rows",
              label,
              icon: Table2,
              run: () => {
                openRows(target, node);
              },
            },
          ]
        : [];
    },
    [client, openRows],
  );
  const cardMenu = useCallback(
    (id: string): MenuContent | null => {
      const node = byId.get(id);
      if (!node || id === "more-upstream") return null;
      const items: MenuItem[] = [
        ...(roots.includes(id)
          ? []
          : [
              {
                key: "trace",
                label: traceLabel,
                icon: Route,
                run: () => {
                  traceOnly(id);
                },
              },
            ]),
        ...rowsItem(node, "Preview rows"),
        ...(hasFullPage(node, page.node)
          ? [
              {
                key: "open",
                label:
                  node.node_kind === "metric"
                    ? "Open metric"
                    : "Open full page",
                icon: ArrowRight,
                run: () => {
                  openFullPage(node);
                },
              },
            ]
          : []),
        {
          key: "copy",
          label: "Copy name",
          icon: Copy,
          run: () => {
            copyText(node.name).then(
              () => {
                announce("Copied the name");
              },
              () => {
                announce("Select the name to copy it");
              },
            );
          },
        },
      ];
      return { title: node.name, items };
    },
    [byId, roots, traceLabel, traceOnly, rowsItem, page.node, openFullPage],
  );
  /** A drawn line's label, which its popover opens from. */
  const labelOf = useCallback(
    (edge: string) =>
      pane.current?.querySelector<HTMLElement>(
        `[data-edge-id="${CSS.escape(edge)}"]`,
      ) ?? null,
    [],
  );
  const openEdge = useCallback((edge: string, anchor: HTMLElement) => {
    stepAnchor.current = anchor;
    setStep((open) => (open === edge ? undefined : edge));
  }, []);
  const edgeMenu = useCallback(
    (edgeId: string): MenuContent | null => {
      const found = edgeById.get(edgeId);
      const from = found && byId.get(found.source),
        to = found && byId.get(found.target);
      if (!from || !to) return null;
      const label = labelOf(edgeId);
      // The count is known once the step's columns are cached; a step that
      // reads none, or has no label to open, offers nothing here.
      const cached = client.getQueryData(nodeColumnsQuery(to.id).queryKey);
      const count = cached && stepColumns(cached, from).length;
      const items: MenuItem[] = [
        ...(state.level === "models" && label && count !== 0
          ? [
              {
                key: "columns",
                label:
                  count === undefined
                    ? "Show the columns it reads"
                    : `Show the ${String(count)} ${count === 1 ? "column" : "columns"} it reads`,
                icon: Columns3,
                run: () => {
                  openEdge(edgeId, label);
                },
              },
            ]
          : []),
        {
          key: "trace",
          label: `Trace ${displayName(from)}`,
          icon: Route,
          run: () => {
            traceOnly(from.id);
          },
        },
        ...rowsItem(from, `Preview rows of ${displayName(from)}`),
      ];
      return {
        title: `${from.name} → ${to.name}`,
        name: `${from.name} to ${to.name}`,
        items,
      };
    },
    [
      edgeById,
      byId,
      state.level,
      openEdge,
      traceOnly,
      rowsItem,
      client,
      labelOf,
    ],
  );

  const board: Board = useMemo(
    () => ({
      ...(peek !== undefined ? { peek } : {}),
      ...(path !== undefined ? { path } : {}),
      flow: flowing,
      previewId,
      pick,
      reveal,
      cardMenu,
      edgeMenu,
      openEdge,
      trigger: menu.trigger,
      nodes: byId,
    }),
    [
      peek,
      path,
      flowing,
      previewId,
      pick,
      reveal,
      cardMenu,
      edgeMenu,
      openEdge,
      menu.trigger,
      byId,
    ],
  );
  const flowReady = useCallback(() => {
    fit();
    restoreFocus();
  }, [fit, restoreFocus]);
  const nodeClick = useCallback(
    (_: unknown, node: { id: string }) => {
      if (node.id !== "more-upstream") pick(node.id);
    },
    [pick],
  );
  const paneClick = useCallback(() => {
    setPeek(undefined);
    setPicked(undefined);
  }, []);
  const edgeEnter = useCallback((_: unknown, edge: { id: string }) => {
    setHover(edge.id);
  }, []);
  const edgeLeave = useCallback(() => {
    setHover(undefined);
  }, []);
  const edgeClick = useCallback(
    (event: ReactMouseEvent, edge: { id: string }) => {
      const label = labelOf(edge.id);
      if (label) openEdge(edge.id, label);
      event.stopPropagation();
    },
    [labelOf, openEdge],
  );
  const showMenu = menu.show;
  const edgeContextMenu = useCallback(
    (event: ReactMouseEvent, edge: { id: string }) => {
      const content = edgeMenu(edge.id);
      if (content === null) return;
      if (showMenu(content, event.clientX, event.clientY, labelOf(edge.id)))
        event.preventDefault();
    },
    [edgeMenu, showMenu, labelOf],
  );
  const lines = useMemo(
    () => ({
      ...(hover !== undefined ? { hover } : {}),
      ...(step !== undefined ? { opened: step } : {}),
    }),
    [hover, step],
  );
  const peeked = peek === undefined ? undefined : byId.get(peek);
  const stepEdge = step === undefined ? undefined : edgeById.get(step);
  const stepFrom = stepEdge && byId.get(stepEdge.source),
    stepTo = stepEdge && byId.get(stepEdge.target);
  const stepType = stepEdge?.data.edgeType ?? "";
  const tracing = picked === undefined ? undefined : byId.get(picked);

  return (
    <BoardContext.Provider value={board}>
      <LinesContext.Provider value={lines}>
        <div className="lineage-bar">
          <div className="lineage-bar-start">
            {tracing ? (
              <>
                <span className="lineage-tracing">
                  Tracing <strong>{displayName(tracing)}</strong>
                </span>
                <button
                  type="button"
                  className="mb-button"
                  aria-label="Clear the trace"
                  onClick={clear}
                >
                  <X aria-hidden="true" size={14} />
                  Clear
                </button>
              </>
            ) : (
              !compact && (
                <p className="lineage-hint">
                  <span className="lineage-hint-pointer">
                    Pick a card to trace its path. Right-click a card or a line
                    for more.
                  </span>
                  <span className="lineage-hint-touch">
                    Tap a card to trace its path. Press and hold a card or a
                    line for more.
                  </span>
                </p>
              )
            )}
          </div>
          {!compact && (
            <div className="lineage-bar-end">
              <div
                className="mb-segmented"
                role="group"
                aria-label="Dots on the lines"
              >
                {(
                  [
                    [true, "Flow"],
                    [false, "Still"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={flowing === value}
                    onClick={() => {
                      setFlowChoice(value);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                ref={legendAnchor}
                type="button"
                className="mb-button"
                aria-haspopup="dialog"
                aria-expanded={legend}
                onClick={() => {
                  setLegend((open) => !open);
                }}
              >
                <BookOpen aria-hidden="true" size={14} />
                How to read the lineage
              </button>
            </div>
          )}
        </div>
        <div
          ref={canvas}
          className={`lineage-canvas ${vertical ? "lineage-vertical" : ""} ${peeked ? "lineage-peeking" : ""}`}
          onFocus={() => {
            hadFocus.current = true;
          }}
          onBlur={(event) => {
            // Focus that moves somewhere else on the page leaves the canvas;
            // focus lost with a removed element (no next target) does not.
            if (
              event.relatedTarget instanceof Node &&
              !event.currentTarget.contains(event.relatedTarget)
            )
              hadFocus.current = false;
          }}
        >
          <div className="lineage-pane" ref={pane}>
            <ReactFlow
              key={drawKey}
              // React Flow's pan and zoom exist only from here on, so the first
              // Fit of each drawing runs here and not only in the effect above.
              onInit={flowReady}
              nodes={nodes}
              edges={edges}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              proOptions={PRO_OPTIONS}
              defaultViewport={START}
              minZoom={MIN_ZOOM}
              maxZoom={MAX_ZOOM}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              // A card's own links and buttons take the keyboard, and each line's
              // label is a button; the card and line themselves would be stops
              // that show nothing.
              nodesFocusable={false}
              edgesFocusable={false}
              // Drag, the wheel and two fingers pan; a pinch, or Ctrl or Cmd with
              // the wheel, zooms at the pointer.
              panOnDrag
              panOnScroll
              zoomOnScroll={false}
              zoomOnPinch
              zoomActivationKeyCode={null}
              zoomOnDoubleClick={false}
              // Stable handlers: React Flow hands them to every card and line, so
              // a new one each render would redraw them all on every hover.
              onNodeClick={nodeClick}
              onPaneClick={paneClick}
              onEdgeMouseEnter={edgeEnter}
              onEdgeMouseLeave={edgeLeave}
              onEdgeClick={edgeClick}
              onEdgeContextMenu={edgeContextMenu}
            >
              <Background
                variant={BackgroundVariant.Dots}
                color="var(--mb-chart-axis)"
                size={2}
                gap={24}
              />
              <ZoomBar
                onFit={() => {
                  fit(motion());
                }}
              />
              <Panel
                position="bottom-right"
                className="react-flow__attribution"
              >
                <a
                  href="https://reactflow.dev"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  React Flow
                </a>
              </Panel>
            </ReactFlow>
          </div>
          {more && (
            <button
              type="button"
              className="lineage-expand link"
              onClick={expand}
            >
              {more.name}
            </button>
          )}
          {peeked && (
            <DockedPreview
              ref={preview}
              id={previewId}
              node={peeked}
              graph={graph}
              {...(page.node !== undefined ? { current: page.node } : {})}
              onMove={(id) => {
                setPeek(id);
                setPicked(id);
                requestAnimationFrame(() => {
                  document
                    .getElementById(`${previewId}-title`)
                    ?.focus({ preventScroll: true });
                });
              }}
              onClose={closePreview}
              onRows={openRows}
            />
          )}
        </div>
        {menu.element}
        <Popover
          anchor={legendAnchor}
          open={legend}
          title="How to read the lineage"
          onClose={() => {
            setLegend(false);
          }}
        >
          <Legend columns={state.level === "columns"} />
        </Popover>
        {stepFrom && stepTo && (
          <Popover
            anchor={stepAnchor}
            open
            title="Step"
            view={step}
            onClose={() => {
              setStep(undefined);
            }}
          >
            <StepBody
              from={stepFrom}
              to={stepTo}
              level={state.level}
              edgeType={stepType}
              onTrace={() => {
                setStep(undefined);
                traceOnly(stepFrom.id);
              }}
            />
          </Popover>
        )}
        {rows && (
          <RowsSheet
            target={rows.target}
            node={rows.node}
            onClose={() => {
              setRows(undefined);
            }}
          />
        )}
      </LinesContext.Provider>
    </BoardContext.Provider>
  );
}

/** The lineage canvas: pan, zoom, trace, the docked preview and the menus. */
export function Canvas(props: {
  graph: Graph;
  root: string;
  state: LineageState;
  expand?: () => void;
  compact: boolean;
}) {
  return (
    <ReactFlowProvider>
      <Board {...props} />
    </ReactFlowProvider>
  );
}
