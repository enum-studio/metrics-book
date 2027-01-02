import { createRoot } from "react-dom/client";
import { count, FOLDERED, input } from "./nav-contract/fixture";
import { navObject } from "./nav-contract/nav-object";
import { navIcon } from "./nav-icons";
import type { NavLinkProps } from "./nav-templates/host";
import { Side } from "./nav-templates/side";
import "../styles.css";
import "./navigation.css";

/*
 * Our navigation with folders, in the phone's drawer and as the narrow column.
 * Only nav-folders-browser.test.ts serves it.
 */
const LONG = "Orders and returns of every shop and warehouse in one place";
const [supply, ...others] = FOLDERED.groups;
const shell = {
  ...FOLDERED,
  groups: [
    ...(supply === undefined
      ? []
      : [
          {
            ...supply,
            pages: supply.pages.map((page) =>
              page.folder?.name === "Orders"
                ? { ...page, folder: { ...page.folder, name: LONG } }
                : page,
            ),
          },
        ]),
    ...others,
  ],
};

const asked = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", asked.has("dark"));
const compact = asked.has("compact");
const nav = navObject(
  input({
    shell,
    team: "supply",
    path: "/pages/orders/late",
    place: compact ? "side" : "menu",
    compact,
    counts: { "app:purchasing/orders": count(3, "orders to approve") },
    recent: [{ target: "orders/new", label: LONG }],
  }),
);

const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <aside
    className={`navigation-sidebar look-rail flex h-dvh flex-col bg-page text-ink ${compact ? "w-13" : "w-72 max-w-[85vw]"}`}
  >
    <Side
      nav={nav}
      edge={null}
      panel={null}
      mb={{
        Link: ({ to, ...props }: NavLinkProps) => (
          <a {...props} href={to === "home" ? "/" : to.href} />
        ),
        fold: (id) => {
          document.body.dataset["fold"] = id;
        },
        team: () => undefined,
        dark: asked.has("dark"),
        icon: navIcon,
        Select: ({ children, className, value, onChange }) => (
          <select className={className} value={value} onChange={onChange}>
            {children}
          </select>
        ),
        NewSection: () => null,
      }}
    />
  </aside>,
);
