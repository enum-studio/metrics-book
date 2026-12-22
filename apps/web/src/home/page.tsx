import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { HrefLink, KindLink, SectionOnly } from "../shell/ui";
import {
  Activity,
  Bell,
  BookOpen,
  ChartLine,
  Check,
  ChevronRight,
  Database,
  EyeOff,
  FileText,
  LayoutDashboard,
  type LucideIcon,
  MessageCircleQuestion,
  MoreHorizontal,
  Table2,
  TriangleAlert,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { type Tree, treeQuery } from "../api/catalog";
import { ownHomeQuery } from "../api/curation";
import { followsQuery } from "../catalog/metric/ownership";
import { inboxCountQuery } from "../inbox/data";
import { personalCountQuery } from "../questions/data";
import {
  pinsQuery,
  refusalText,
  useSavedActions,
  type Pin,
} from "../saved/queries";
import { useUndoNotice } from "../saved/undo";
import { Popover } from "../shell/popover";
import { ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { meQuery } from "../shell/theme";
import { useViewing } from "../shell/viewing";
import {
  type AttentionKind,
  DEFAULT_ATTENTION,
  type HealthItem,
  healthState,
  HOME_QUESTIONS,
  metricOwnershipQuery,
  moved,
  questionsForMeQuery,
  type RecentItem,
  useAttentionChoice,
  useReorderPins,
} from "./data";
import { FailedFigure, PinnedFigure, useFigure, VALUE_TILES } from "./figures";
import {
  CARD,
  HomeSection,
  ICON_BUTTON,
  ROW,
  ROW_LINK,
  RowList,
  TAP,
} from "./parts";
import { CustomizeKeyNumbers } from "./customize";
import { ConnectNudge } from "./connect-nudge";
import { TeamSection } from "./team";
import { standardLead } from "./lead";
import { useTeamChoice } from "../pages/rail";
import { ShortText } from "../catalog/short-text";

/** Yours and Following show this many rows before "All". */
const SHORT_LIST = 5;

type TreeMetric = Tree["domains"][number]["metrics"][number];
type Located = TreeMetric & { area: string };

/** Every metric the tree lists, by `dataset.name` as pins and owners name it, with its area as words. */
function locate(tree: Tree) {
  const byTarget = new Map<string, Located>();
  for (const domain of tree.domains) {
    const parts = domain.name?.split(".").filter(Boolean) ?? [];
    const area =
      parts.length > 0
        ? parts.map((part) => sentence(part)).join(" · ")
        : "Other";
    for (const metric of domain.metrics) {
      const located = { ...metric, area };
      byTarget.set(`${metric.dataset}.${metric.name}`, located);
    }
  }
  return byTarget;
}

const fold = (email: string) => email.trim().toLocaleLowerCase("en");
const metricLabel = (metric: TreeMetric) =>
  metric.label ?? sentence(metric.name);

export default function Home() {
  const me = useQuery(meQuery);
  const viewing = useViewing();
  if (me.error !== null) return <ErrorState error={me.error} />;
  if (me.data === undefined) return <Loading what="your home" />;
  // Pins, ownership and questions belong to a person's own sign-in: the demo's
  // visitor, a service account and an admin viewing as someone read the key
  // numbers and the team's pages.
  const own =
    me.data.kind === "person" &&
    viewing.data === null &&
    viewing.error === null;
  if (me.data.kind === "person" && viewing.isPending)
    return <Loading what="your home" />;
  return (
    <>
      <h1 className="page-title">Home</h1>
      {own ? (
        <PersonHome email={me.data.email} />
      ) : (
        <div className="mt-6 grid gap-8">
          <KeyNumbers />
          <TeamPages pinned={false} />
        </div>
      )}
    </>
  );
}

/**
 * The metrics you own, from the owners list, and the ones you follow and do
 * not own, from your follows. Following does not wait for the owners list:
 * until it answers, a metric you own and follow shows under Following too.
 */
function useOwnership(email: string) {
  const owners = useQuery(metricOwnershipQuery);
  const follows = useQuery(followsQuery);
  const mine = (owners.data ?? [])
    .filter(
      (row) =>
        row.owner?.email !== undefined && fold(row.owner.email) === fold(email),
    )
    .map((row) => row.metric);
  const owned = new Set(mine);
  const followed = (follows.data?.metrics ?? []).filter(
    (metric) => !owned.has(metric),
  );
  return { owners, follows, mine, followed };
}

/**
 * The person's own home. Each section reads its own data and shows only when
 * it has something. The page waits for the reads above Yours, the home read
 * included, so the top does not move: it brings Recent, the attention choice
 * and data health, and is the slowest of them. Yours waits for the owners
 * list and Following for the follows, and a pinned metric's number fills in
 * as it comes. When the home read fails, Your team says so and the rest stays.
 */
function PersonHome({ email }: { email: string }) {
  const pins = useQuery(pinsQuery);
  const home = useQuery(ownHomeQuery);
  const reads = [
    pins,
    home,
    useQuery(treeQuery),
    useQuery(questionsForMeQuery),
    useQuery(personalCountQuery),
    useQuery(inboxCountQuery()),
  ];
  const { mine, followed } = useOwnership(email);
  const notice = useUndoNotice();
  // Only a read's first answer is waited for. A section mounting on a failed
  // read retries it, which makes it pending again; waiting for that too would
  // unmount the sections and start the retry over, round after round.
  if (reads.some((each) => each.isPending && each.errorUpdatedAt === 0))
    return <Loading what="your home" />;
  const recent = home.data?.recent?.items ?? [];
  const health = home.data?.health?.items ?? [];
  // Yours and Following share a row from 1280 px; either alone takes the width.
  const pair = mine.length > 0 && followed.length > 0;
  return (
    <>
      {notice.element}
      <SectionOnly section="settings">
        <ConnectNudge />
      </SectionOnly>
      <div className="mt-6 grid gap-8 xl:grid-cols-2">
        <Attention
          kinds={home.data?.attention ?? DEFAULT_ATTENTION}
          health={health}
        />
        <OwnKeyNumbers onUnpinned={notice.show} />
        <Pinned onUnpinned={notice.show} />
        <Recent items={recent} />
        <Yours email={email} wide={!pair} health={health} />
        <Following email={email} wide={!pair} />
        <OwnTeamPages />
      </div>
    </>
  );
}

/** The kinds the section's menu turns on and off, in its order. */
const CHOICES = [
  { kind: "alerts", label: "Alerts", icon: Bell },
  { kind: "data_health", label: "Data health", icon: Activity },
] as const satisfies readonly {
  kind: AttentionKind;
  label: string;
  icon: LucideIcon;
}[];

/**
 * Needs attention (H1, H1a): the questions waiting for you as rows, the
 * metrics you own that are behind or fail their tests, then one line for
 * unread alerts, which live in the bell. Alerts and data health show when
 * the person keeps them on. Shown only when not empty; when it is empty with
 * a kind turned off, one quiet line keeps the menu within reach.
 */
function Attention({
  kinds,
  health,
}: {
  kinds: readonly AttentionKind[];
  health: HealthItem[];
}) {
  const questions = useQuery(questionsForMeQuery);
  const counts = useQuery(personalCountQuery);
  const inbox = useQuery(inboxCountQuery());
  const alerts = kinds.includes("alerts");
  const wrong = kinds.includes("data_health") ? health : [];
  const inboxError = alerts ? inbox.error : null;
  // Held here: the menu moves between the quiet line and the section's
  // header as rows come and go, and should stay open while it does.
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = (
    <AttentionMenu kinds={kinds} open={menuOpen} setOpen={setMenuOpen} />
  );
  if (questions.error !== null && inboxError !== null && wrong.length === 0)
    return (
      <HomeSection id="attention" title="Needs attention" aside={menu}>
        <ErrorState error={questions.error} />
      </HomeSection>
    );
  // A failed read takes only its own line; the other's rows stay.
  const rows = questions.data?.questions ?? [];
  const unread = alerts ? (inbox.data?.unread_count ?? 0) : 0;
  if (
    rows.length === 0 &&
    unread === 0 &&
    wrong.length === 0 &&
    questions.error === null &&
    inboxError === null
  )
    return <HiddenKinds kinds={kinds} menu={menu} />;
  const all = counts.data?.for_me_open ?? rows.length;
  return (
    <HomeSection
      id="attention"
      title="Needs attention"
      aside={
        <span className="flex items-center gap-2">
          {all > HOME_QUESTIONS && (
            <SectionOnly section="questions">
              <Link
                to="/questions"
                search={{ tab: "you" }}
                className={`link ${TAP}`}
              >
                All {all} questions
              </Link>
            </SectionOnly>
          )}
          {menu}
        </span>
      }
    >
      <RowList>
        {questions.error !== null && (
          <FailedLine what="The questions waiting for you could not be loaded." />
        )}
        {rows.map((question) => (
          <li key={question.id} className={ROW} data-attention="question">
            <Glyph icon={MessageCircleQuestion} />
            <span className="flex min-w-0 flex-1 flex-col">
              <KindLink
                kind="question"
                values={{ id: question.id }}
                className={ROW_LINK}
                render={(content) => (
                  <Link
                    to="/questions/$id"
                    params={{ id: question.id }}
                    className={ROW_LINK}
                  >
                    {content}
                  </Link>
                )}
              >
                {question.title}
              </KindLink>
              <span className="truncate text-meta text-ink-muted">
                For you to answer · {question.resource.label}
              </span>
            </span>
          </li>
        ))}
        {wrong.map((item) => (
          <li
            key={item.metric}
            className={ROW}
            data-attention="data_health"
            data-home-metric={item.metric}
          >
            <Glyph icon={Activity} />
            <span className="flex min-w-0 flex-1 flex-col">
              <HrefLink href={item.href} className={ROW_LINK}>
                {item.label}
              </HrefLink>
              <span className="truncate text-meta text-worse">
                {healthState(item)}
              </span>
            </span>
          </li>
        ))}
        {inboxError !== null && (
          <FailedLine what="Your unread alerts could not be loaded." />
        )}
        {unread > 0 && (
          <li className={ROW} data-attention="alerts">
            <Glyph icon={Bell} />
            <HrefLink href="/inbox" className={ROW_LINK}>
              {unread === 1
                ? "1 unread alert"
                : `${String(unread)} unread alerts`}
            </HrefLink>
          </li>
        )}
      </RowList>
    </HomeSection>
  );
}

/**
 * In place of an empty Needs attention while a kind is turned off: what is
 * hidden, and the menu to show it again. Nothing when every kind is on.
 */
function HiddenKinds({
  kinds,
  menu,
}: {
  kinds: readonly AttentionKind[];
  menu: ReactNode;
}) {
  const off = CHOICES.filter((choice) => !kinds.includes(choice.kind));
  if (off.length === 0) return null;
  const text =
    off.length === CHOICES.length
      ? "Alerts and data health are hidden from your home."
      : `${off[0]?.label ?? ""} ${off[0]?.kind === "alerts" ? "are" : "is"} hidden from your home.`;
  return (
    <div
      className="flex min-w-0 items-center gap-1 text-meta text-ink-muted xl:col-span-2"
      data-attention-hidden
    >
      <span className="min-w-0">{text}</span>
      {menu}
    </div>
  );
}

/** The section's menu: which kinds Needs attention holds, kept per person. */
function AttentionMenu({
  kinds,
  open,
  setOpen,
}: {
  kinds: readonly AttentionKind[];
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const choose = useAttentionChoice();
  const toggle = (kind: AttentionKind) => {
    setFailure(null);
    // Any other kind already stored stays as it is.
    const next = kinds.includes(kind)
      ? kinds.filter((each) => each !== kind)
      : [...kinds, kind];
    choose.mutate(next, {
      onError: (error) => {
        setFailure(refusalText(error, "Your choice could not be saved."));
      },
    });
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label="Needs attention options"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Choose what shows here"
        className={ICON_BUTTON}
        onClick={() => {
          setFailure(null);
          setOpen(!open);
        }}
      >
        <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title="Show in Needs attention"
        onClose={() => {
          setOpen(false);
        }}
      >
        {CHOICES.map(({ kind, label, icon: Icon }) => {
          const on = kinds.includes(kind);
          return (
            <button
              key={kind}
              type="button"
              className="opt-row"
              aria-pressed={on}
              // aria-disabled, not disabled: a disabled button drops the
              // keyboard's focus while the choice saves.
              aria-disabled={choose.isPending || undefined}
              onClick={() => {
                if (!choose.isPending) toggle(kind);
              }}
            >
              <Icon size={15} aria-hidden="true" />
              <span>{label}</span>
              {on && <Check size={16} className="opt-check" aria-hidden />}
            </button>
          );
        })}
        {failure !== null && (
          <p role="alert" className="pop-note">
            {failure}
          </p>
        )}
      </Popover>
    </>
  );
}

function FailedLine({ what }: { what: string }) {
  return (
    <li className={ROW} data-attention="failed">
      <Glyph icon={TriangleAlert} />
      <span role="alert" className="min-w-0 flex-1 text-ink-secondary">
        {what} Reload the page to try again.
      </span>
    </li>
  );
}

function Glyph({ icon: Icon }: { icon: typeof Bell }) {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-nav-item bg-sunken text-ink-secondary">
      <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
}

/** Metric tiles: two to a row up to 1279 px, four from 1280 px, so eight are 4 + 4. */
const TILE_GRID = "grid grid-cols-2 gap-3 min-w-0 xl:grid-cols-4 [&>*]:min-w-0";

type OnUnpinned = (message: string, undo?: () => Promise<unknown>) => void;

/**
 * The metrics a home leads with when nothing is pinned, the picked team's or
 * the project's, as far as the reader's catalog lists them.
 */
function useStandard() {
  const tree = useQuery(treeQuery);
  const { shell, me, curated, choices, selected } = useTeamChoice();
  const home = useQuery({ ...ownHomeQuery, enabled: me?.kind === "person" });
  const where = tree.data && locate(tree.data);
  const waiting =
    where === undefined ||
    shell.isPending ||
    me === undefined ||
    (me.kind === "person" && home.isPending);
  const {
    leads,
    team,
    curated: fromCuration,
  } = waiting
    ? { leads: undefined, team: undefined, curated: false }
    : standardLead([...where.values()], shell.data, curated, selected);
  return {
    where,
    leads,
    team,
    fromCuration,
    title:
      team === undefined
        ? "Key numbers"
        : `Key numbers · ${choices.get(team) ?? sentence(team)}`,
  };
}

/**
 * Your team's pages. Where its curated numbers lead the home, their name cards
 * go: the tiles above name them. A person's own pins lead instead of them.
 */
function TeamPages({ pinned }: { pinned: boolean }) {
  const { leads = [], team, fromCuration } = useStandard();
  return (
    <TeamSection
      led={
        pinned || team === undefined || !fromCuration
          ? undefined
          : {
              role: team,
              targets: new Set(
                leads.map((metric) => `${metric.dataset}.${metric.name}`),
              ),
            }
      }
    />
  );
}

/** The team's pages for a person, whose pins are read; until then every card stays. */
function OwnTeamPages() {
  const pins = useQuery(pinsQuery);
  return (
    <TeamPages
      pinned={
        pins.data === undefined ||
        pins.data.items.some(
          (pin) => pin.kind === "metric" && pin.state === "ok",
        )
      }
    />
  );
}

/**
 * Key numbers: what the team or the project leads its home with, as tiles with
 * a value, its change on last year and a trend. It gives a home with no pinned
 * metric numbers at a glance: the demo's visitor, a service account, an admin
 * viewing as someone, and a person who has pinned no metric. Each number is
 * the values read a pinned tile makes; a tile whose read failed says so.
 * Absent when there is no key number to show.
 */
function KeyNumbers() {
  const { leads = [], title } = useStandard();
  if (leads.length === 0) return null;
  return (
    <HomeSection id="key-numbers" title={title}>
      <ul className={TILE_GRID}>
        <StandardTiles leads={leads} />
      </ul>
    </HomeSection>
  );
}

function StandardTiles({ leads }: { leads: readonly Located[] }) {
  return leads.map((metric, place) => {
    const target = `${metric.dataset}.${metric.name}`;
    return (
      <li key={target} className="flex min-w-0" data-key-number={target}>
        <MetricTile
          label={metricLabel(metric)}
          target={target}
          href={`/catalog/metrics/${encodeURIComponent(metric.dataset)}/${encodeURIComponent(metric.name)}`}
          metric={metric}
          value={place}
        />
      </li>
    );
  });
}

/**
 * The person's key numbers: the metrics they pinned, in their order, under
 * "Key numbers". With none open, the picked team's, else the project's, and
 * the heading names the team. Customize sits beside either. A metric whose
 * number they may not see says "Hidden for you". One they may no longer open
 * is not shown: the api leaves it out.
 * The first tiles draw a number and the rest are plain, so a long list reads
 * no more than the project's own does.
 */
function OwnKeyNumbers({ onUnpinned }: { onUnpinned: OnUnpinned }) {
  const answer = useQuery(pinsQuery);
  const { where, leads, title } = useStandard();
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const pins = (answer.data?.items ?? [])
    .filter((pin) => pin.kind === "metric")
    .toSorted((a, b) => a.position - b.position);
  const open = pins.filter((pin) => pin.state === "ok");
  const places = new Map(
    open.slice(0, VALUE_TILES).map((pin, index) => [pin, index]),
  );
  const choices = [...(where ?? [])].map(([target, metric]) => ({
    target,
    label: metricLabel(metric),
    area: metric.area,
  }));
  if (pins.length === 0 && choices.length === 0) return null;
  // A choice starts from the person's pins or the standard numbers, so both
  // are read before it can.
  const customize =
    answer.data !== undefined && leads !== undefined && choices.length > 0;
  return (
    <HomeSection
      id="key-numbers"
      title={open.length === 0 ? title : "Key numbers"}
      aside={
        customize ? (
          <button
            type="button"
            className={`link ${TAP}`}
            aria-haspopup="dialog"
            onClick={(event) => {
              setOpener(event.currentTarget);
            }}
          >
            Customize
          </button>
        ) : undefined
      }
    >
      <ul className={TILE_GRID}>
        {open.length === 0 && <StandardTiles leads={leads ?? []} />}
        {pins.map((pin) => (
          <li
            key={pin.target}
            className="relative flex min-w-0"
            data-pin={pin.kind}
          >
            {pin.state === "ok" ? (
              <MetricTile
                label={pin.label}
                target={pin.target}
                href={pin.href}
                metric={where?.get(pin.target)}
                value={places.get(pin) ?? null}
                menu
              />
            ) : (
              <HiddenTile pin={pin} onUnpinned={onUnpinned} />
            )}
            <PinMenu
              pin={pin}
              pins={pins}
              revision={answer.data?.revision ?? ""}
              onUnpinned={onUnpinned}
            />
          </li>
        ))}
      </ul>
      {opener !== null && leads !== undefined && (
        <CustomizeKeyNumbers
          standard={leads.map((metric) => `${metric.dataset}.${metric.name}`)}
          metrics={choices}
          opener={opener}
          onClose={() => {
            setOpener(null);
          }}
        />
      )}
    </HomeSection>
  );
}

/**
 * Pinned (H1a): every pin but a metric, as a card like Recent's, each with
 * its pin menu. A pin the person may no longer open, hidden from them or
 * removed from the project, is not in the answer, so it is not shown or
 * counted. Pinned metrics are the person's key numbers.
 */
function Pinned({ onUnpinned }: { onUnpinned: OnUnpinned }) {
  const answer = useQuery(pinsQuery);
  if (answer.isError)
    return (
      <HomeSection id="pins" title="Pinned">
        <ErrorState error={answer.error} />
      </HomeSection>
    );
  const ordered = (answer.data?.items ?? [])
    .filter((pin) => pin.kind !== "metric")
    .toSorted((a, b) => a.position - b.position);
  if (ordered.length === 0) return null;
  const revision = answer.data?.revision ?? "";
  return (
    <HomeSection id="pins" title="Pinned" count={ordered.length}>
      <ul className={OPENED_GRID} data-also-pinned>
        {ordered.map((pin) => (
          <li
            key={`${pin.kind}:${pin.target}`}
            className="relative flex min-w-0"
          >
            <OpenedCard
              kind={pin.kind}
              label={pin.label}
              href={pin.href}
              menu
            />
            <PinMenu
              pin={pin}
              pins={ordered}
              revision={revision}
              onUnpinned={onUnpinned}
            />
          </li>
        ))}
      </ul>
    </HomeSection>
  );
}

const TileIcon = () => (
  <span className="grid size-8 place-items-center rounded-nav-item bg-accent-soft text-accent">
    <ChartLine size={17} strokeWidth={1.75} aria-hidden="true" />
  </span>
);

/**
 * A metric tile: its name, area and summary, and on the first tiles its
 * value, change on last year and trend. With a number, the summary shows
 * from 768 px; on a phone the number says enough. A pinned tile leaves room
 * for its pin menu.
 */
function MetricTile({
  label,
  target,
  href,
  metric,
  value,
  menu = false,
}: {
  label: string;
  /** `dataset.name`, as pins name a metric. */
  target: string;
  /** Null where the stack serves no metric pages: the tile is no link. */
  href: string | null;
  metric?: Located;
  /** The tile's place in the home's read order; null draws no number. */
  value: number | null;
  menu?: boolean;
}) {
  const shown = metric?.short_name ?? label;
  const figure = useFigure(target, value);
  // The button leaves once its number is read or refused. Whoever pressed it
  // then stands on the tile, not at the top of the page, which stays where it
  // was scrolled to.
  const tile = useRef<HTMLDivElement>(null);
  const pressedIn = useRef<Element | null>(null);
  const read = figure.answer !== undefined;
  const asking = figure.failure?.asking;
  // An answer that comes at once can go from one error to the next without the
  // tile ever being drawn as asking.
  const error = figure.failure?.error;
  useEffect(() => {
    const item = pressedIn.current;
    if (item === null) return;
    if (document.activeElement === document.body)
      item.querySelector("a")?.focus({ preventScroll: true });
    if (read || asking === false) pressedIn.current = null;
  }, [read, asking, error]);
  const card = `${CARD} flex-col items-start gap-1 py-3.5 ${menu ? "pr-11" : ""}`;
  const title = metric?.short_name === undefined ? undefined : label;
  // A button cannot sit inside a link, so here the name is the link and covers
  // the tile, with the button above it.
  if (figure.failure !== null)
    return (
      <div ref={tile} className={`${card} relative`}>
        <TileIcon />
        <span className="font-medium" title={title}>
          <HrefLink href={href} className="after:absolute after:inset-0">
            {shown}
          </HrefLink>
        </span>
        {metric !== undefined && (
          <span className="text-meta text-ink-muted">{metric.area}</span>
        )}
        <FailedFigure
          failure={figure.failure}
          label={shown}
          onAgain={() => {
            pressedIn.current = tile.current?.parentElement ?? null;
          }}
        />
      </div>
    );
  return (
    <HrefLink href={href} className={card}>
      <TileIcon />
      <span className="font-medium" title={title}>
        {shown}
      </span>
      {metric !== undefined && (
        <span className="text-meta text-ink-muted">{metric.area}</span>
      )}
      {value !== null && <PinnedFigure figure={figure} label={shown} />}
      {metric?.summary != null && metric.summary !== "" && (
        <span
          className={`line-clamp-2 text-meta text-ink-secondary ${value !== null ? "max-md:hidden" : ""}`}
        >
          <ShortText text={metric.summary} />
        </span>
      )}
    </HrefLink>
  );
}

/**
 * A pinned metric the person may open and not see the number of: the name
 * they pinned it under, and Remove. There is no Undo.
 */
function HiddenTile({ pin, onUnpinned }: { pin: Pin; onUnpinned: OnUnpinned }) {
  const { unpin } = useSavedActions();
  return (
    <div
      className="flex min-w-0 flex-1 flex-col items-start gap-1 rounded-card border border-border bg-surface px-3.5 py-3.5 pr-11"
      data-pin-hidden
    >
      <span className="grid size-8 place-items-center rounded-nav-item bg-sunken text-ink-secondary">
        <EyeOff size={17} strokeWidth={1.75} aria-hidden="true" />
      </span>
      <span className="font-medium">Hidden for you</span>
      <span className="text-meta [overflow-wrap:anywhere] text-ink-muted">
        {pin.label}
      </span>
      {unpin.isError && (
        <span role="alert" className="text-meta text-worse">
          {refusalText(unpin.error, "The pin could not be removed.")}
        </span>
      )}
      <button
        type="button"
        className="mb-button mt-1"
        aria-label={`Remove ${pin.label}`}
        disabled={unpin.isPending}
        onClick={() => {
          unpin.mutate(pin, {
            onSuccess: () => {
              onUnpinned(`Removed ${pin.label}`);
            },
          });
        }}
      >
        Remove
      </button>
    </div>
  );
}

/**
 * Move a pin earlier, later or to the front of its section, or unpin it. The
 * api keeps the other section's pins in their order after the ones it is given.
 */
function PinMenu({
  pin,
  pins,
  revision,
  onUnpinned,
}: {
  pin: Pin;
  pins: Pin[];
  revision: string;
  onUnpinned: OnUnpinned;
}) {
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const reorder = useReorderPins();
  const { pin: repin, unpin } = useSavedActions();
  const at = pins.findIndex(
    (each) => each.kind === pin.kind && each.target === pin.target,
  );
  const move = (to: number) => {
    setFailure(null);
    reorder.mutate(
      { order: moved(pins, at, to), revision },
      {
        onSuccess: () => {
          setOpen(false);
        },
        onError: (error) => {
          setFailure(refusalText(error, "The pins could not be moved."));
        },
      },
    );
  };
  const drop = () => {
    setFailure(null);
    unpin.mutate(pin, {
      onSuccess: () => {
        setOpen(false);
        // A metric whose number is hidden for the person gets no Undo.
        if (pin.state === "ok")
          onUnpinned(`Unpinned ${pin.label}`, () => repin.mutateAsync(pin));
        else onUnpinned(`Removed ${pin.label}`);
      },
      onError: (error) => {
        setFailure(refusalText(error, "The pin could not be removed."));
      },
    });
  };
  // Marked aria-disabled while busy, so the focused choice keeps the focus.
  const busy = reorder.isPending || unpin.isPending;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label={`Pin options for ${pin.label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Pin options"
        className={`${ICON_BUTTON} ${pin.kind === "metric" ? "top-2" : "top-1/2 -translate-y-1/2"} absolute right-2`}
        onClick={() => {
          setFailure(null);
          setOpen(!open);
        }}
      >
        <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={pin.label}
        onClose={() => {
          setOpen(false);
        }}
      >
        {at > 0 && (
          <button
            type="button"
            className="opt-row"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) move(at - 1);
            }}
          >
            Move earlier
          </button>
        )}
        {at < pins.length - 1 && (
          <button
            type="button"
            className="opt-row"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) move(at + 1);
            }}
          >
            Move later
          </button>
        )}
        {at > 1 && (
          <button
            type="button"
            className="opt-row"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) move(0);
            }}
          >
            Move to the front
          </button>
        )}
        <button
          type="button"
          className="opt-row"
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) drop();
          }}
        >
          Unpin
        </button>
        {failure !== null && (
          <p role="alert" className="pop-note">
            {failure}
          </p>
        )}
      </Popover>
    </>
  );
}

/** Recent shows this many of the api's newest visits (H1a). */
const RECENT_SHOWN = 6;
/** On a phone Recent shows this many. */
const RECENT_PHONE = 4;

/** Each kind's icon on a Recent or pinned card; it stands in for a kind label. */
const KIND_ICONS: Record<Pin["kind"], LucideIcon> = {
  metric: ChartLine,
  page: LayoutDashboard,
  view: LayoutDashboard,
  report: FileText,
  dataset: Database,
  model: Table2,
  term: BookOpen,
  source: Database,
};

/** Compact cards: three to a row from 1280 px, two from 640 px, one on a phone. */
const OPENED_GRID = "grid gap-2 sm:grid-cols-2 xl:grid-cols-3";

/** What Recent and the pinned pages show alike: an icon and a name that opens. */
function OpenedCard({
  kind,
  label,
  href,
  menu = false,
}: {
  kind: Pin["kind"];
  label: string;
  /** Null when nothing opens it: the card is plain text. */
  href: string | null;
  /** Leaves room for a pin menu. */
  menu?: boolean;
}) {
  const Icon = KIND_ICONS[kind];
  const content = (
    <>
      <span className="grid size-7 shrink-0 place-items-center rounded-nav-item bg-sunken text-ink-secondary">
        <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 truncate" title={label}>
        {label}
      </span>
    </>
  );
  const className = `${CARD} py-2 ${menu ? "pr-11" : ""}`;
  return href === null ? (
    <span className={className}>{content}</span>
  ) : (
    <HrefLink href={href} className={className}>
      {content}
    </HrefLink>
  );
}

/**
 * Recent (H1, H1a, H3): the last pages the person opened, newest first, as
 * compact cards across the width. Hidden when there is none.
 */
function Recent({ items }: { items: RecentItem[] }) {
  if (items.length === 0) return null;
  return (
    <HomeSection id="recent" title="Recent">
      <ul className={OPENED_GRID}>
        {items.slice(0, RECENT_SHOWN).map((item, index) => (
          <li
            key={`${item.kind}:${item.target}`}
            // A phone shows the newest four, so Recent stays short.
            className={`flex min-w-0 ${index >= RECENT_PHONE ? "max-sm:hidden" : ""}`}
            data-recent={item.kind}
          >
            <OpenedCard kind={item.kind} label={item.label} href={item.href} />
          </li>
        ))}
      </ul>
    </HomeSection>
  );
}

function MetricRows({
  metrics,
  where,
  limit,
  health = new Map(),
}: {
  metrics: string[];
  where: ReturnType<typeof locate> | undefined;
  limit: number;
  /** What is wrong with each metric, by name; a row without an entry says nothing. */
  health?: ReadonlyMap<string, HealthItem>;
}) {
  return (
    <RowList>
      {metrics.slice(0, limit).map((name) => {
        const metric = where?.get(name);
        const wrong = health.get(name);
        const state = wrong === undefined ? null : healthState(wrong);
        return (
          <li key={name} className={ROW} data-home-metric={name}>
            <span className="flex min-w-0 flex-1 flex-col">
              {metric === undefined ? (
                <span className="text-ink">{sentence(name)}</span>
              ) : (
                <KindLink
                  kind="metric"
                  values={{ dataset: metric.dataset, name: metric.name }}
                  className={ROW_LINK}
                  render={(content) => (
                    <Link
                      to="/catalog/metrics/$dataset/$metric"
                      params={{ dataset: metric.dataset, metric: metric.name }}
                      className={ROW_LINK}
                    >
                      {content}
                    </Link>
                  )}
                >
                  {metricLabel(metric)}
                </KindLink>
              )}
              {metric !== undefined && (
                <span className="truncate text-meta text-ink-muted">
                  {metric.area}
                </span>
              )}
            </span>
            {state !== null && (
              <span
                className="shrink-0 text-right text-meta text-worse"
                data-home-state
              >
                {state}
              </span>
            )}
          </li>
        );
      })}
    </RowList>
  );
}

/**
 * Yours (H1a): five metrics you own, and "All" opens the rest in place. A
 * row names its state only when its data is behind or its tests fail.
 */
function Yours({
  email,
  wide,
  health,
}: {
  email: string;
  wide: boolean;
  health: HealthItem[];
}) {
  const [all, setAll] = useState(false);
  const { owners, mine: metrics } = useOwnership(email);
  const tree = useQuery(treeQuery);
  const failure = owners.error ?? tree.error;
  if (failure !== null)
    return (
      <HomeSection id="yours" title="Yours">
        <ErrorState error={failure} />
      </HomeSection>
    );
  if (metrics.length === 0) return null;
  const where = tree.data ? locate(tree.data) : undefined;
  return (
    <HomeSection
      id="yours"
      title="Yours"
      count={metrics.length}
      wide={wide}
      aside={
        metrics.length > SHORT_LIST && (
          <button
            type="button"
            className={`link inline-flex cursor-pointer items-center gap-0.5 ${TAP}`}
            aria-expanded={all}
            onClick={() => {
              setAll(!all);
            }}
          >
            {all ? "Fewer" : `All ${String(metrics.length)}`}
          </button>
        )
      }
    >
      <MetricRows
        metrics={metrics}
        where={where}
        limit={all ? metrics.length : SHORT_LIST}
        health={new Map(health.map((item) => [item.metric, item]))}
      />
    </HomeSection>
  );
}

/**
 * Following: the metrics you follow and do not own. "All" opens Settings,
 * which lists every metric you follow, so the link counts all of them.
 */
function Following({ email, wide }: { email: string; wide: boolean }) {
  const { follows, followed: metrics } = useOwnership(email);
  const tree = useQuery(treeQuery);
  if (follows.error !== null)
    return (
      <HomeSection id="following" title="Following" wide={wide}>
        <ErrorState error={follows.error} />
      </HomeSection>
    );
  if (tree.isError || metrics.length === 0) return null;
  const where = tree.data ? locate(tree.data) : undefined;
  const total = follows.data?.metrics.length ?? metrics.length;
  return (
    <HomeSection
      id="following"
      title="Following"
      count={metrics.length}
      wide={wide}
      aside={
        metrics.length > SHORT_LIST && (
          <SectionOnly section="settings">
            <Link
              to="/settings/following"
              className={`link inline-flex items-center gap-0.5 ${TAP}`}
            >
              All {total} followed
              <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
            </Link>
          </SectionOnly>
        )
      }
    >
      <MetricRows metrics={metrics} where={where} limit={SHORT_LIST} />
    </HomeSection>
  );
}
