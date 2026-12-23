import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Monitor, Moon, Sun } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";
import { DEMO_ADMIN } from "./admin-preview";
import { settingsGroups } from "./navigation";
import { FACTS, FactLine } from "./overview-facts";
import "./overview.css";
import { Page } from "../admin/ui";
import { brandQuery, type Brand } from "../shell/brand";
import { ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import {
  demoTheme,
  meQuery,
  subscribeTheme,
  type ThemeChoice,
} from "../shell/theme";

const MODE_ICONS = { system: Monitor, light: Sun, dark: Moon };

type SettingsDestination = ReturnType<
  typeof settingsGroups
>[number]["pages"][number];

function SettingsGroup({
  title,
  pages,
  facts,
}: {
  title: string;
  pages: readonly SettingsDestination[];
  facts: boolean;
}) {
  return (
    <section className="settings-group" aria-label={title}>
      <h2 className="section-title">{title}</h2>
      <ul className="settings-destinations">
        {pages.map(({ to, label, icon: Icon }) => {
          const fact = facts ? FACTS[to] : undefined;
          return (
            <li key={to}>
              <Link className="settings-destination" to={to}>
                <Icon
                  className="settings-destination-icon"
                  size={18}
                  strokeWidth={1.7}
                  aria-hidden="true"
                />
                <span>
                  <span className="settings-destination-label">{label}</span>
                  {fact !== undefined && <FactLine useFact={fact} />}
                </span>
                <ChevronRight
                  className="settings-destination-arrow"
                  size={16}
                  aria-hidden="true"
                />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function DemoAppearance({ brand }: { brand: Brand }) {
  const stored = useSyncExternalStore(subscribeTheme, demoTheme);
  const selected = stored ?? brand.default_mode;
  const choices: ThemeChoice[] = ["system", ...brand.modes];
  return (
    <section className="settings-appearance" aria-labelledby="appearance">
      <h2 className="section-title" id="appearance">
        Appearance
      </h2>
      {brand.modes.length === 1 ? (
        <p className="page-note">This demo uses {brand.modes[0]} mode.</p>
      ) : (
        <fieldset disabled>
          <legend className="sr-only">Color mode</legend>
          <div className="mb-segmented max-w-full flex-wrap">
            {choices.map((choice) => {
              const Icon = MODE_ICONS[choice];
              return (
                <label
                  key={choice}
                  className="gap-1.5 has-checked:bg-surface has-checked:font-medium has-checked:text-ink"
                >
                  <input
                    className="sr-only"
                    type="radio"
                    name="demo-theme"
                    checked={selected === choice}
                    readOnly
                  />
                  <Icon aria-hidden="true" size={15} strokeWidth={1.75} />
                  {choice === "system"
                    ? "Use system setting"
                    : sentence(choice)}
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
    </section>
  );
}

export default function Settings() {
  const person = useQuery(meQuery);
  const brand = useQuery(brandQuery);
  if (person.isError)
    return (
      <Page title="Settings">
        <ErrorState error={person.error} />
      </Page>
    );
  if (person.isPending)
    return (
      <Page title="Settings">
        <Loading what="settings" />
      </Page>
    );
  const anonymous = person.data.kind === "anonymous";
  return (
    <Page
      title="Settings"
      note={
        anonymous
          ? "Read-only demo. Your settings and the workspace's show example data."
          : person.data.may_admin
            ? "Your own settings first, then the workspace's. Workspace pages are for admins."
            : "Your own settings: how Metrics Book reaches you, your alerts and your connected apps."
      }
    >
      <div className="settings-overview">
        <div className="settings-identity">
          <section
            aria-label={anonymous ? "Demo profile" : "Signed-in profile"}
            className="settings-profile"
          >
            <span className="settings-avatar" aria-hidden="true">
              {anonymous
                ? "AM"
                : (person.data.name || person.data.email)
                    .slice(0, 1)
                    .toLocaleUpperCase()}
            </span>
            <div className="min-w-0">
              <h2 className="section-title wrap-anywhere">
                {anonymous
                  ? DEMO_ADMIN.name
                  : person.data.name || person.data.email}
              </h2>
              <p>{anonymous ? DEMO_ADMIN.email : person.data.email}</p>
            </div>
            {(anonymous || person.data.may_admin) && (
              <span className="settings-role">Workspace admin</span>
            )}
          </section>
          {anonymous &&
            (brand.isError ? (
              <ErrorState error={brand.error} />
            ) : brand.isPending ? (
              <Loading what="appearance" />
            ) : (
              <DemoAppearance brand={brand.data} />
            ))}
        </div>
        <div className="settings-directory">
          {settingsGroups(
            anonymous || person.data.may_admin,
            anonymous,
            person.data.may_open_secrets === true,
            person.data.ask_in_search === true,
          ).map(({ heading, pages }) => (
            <SettingsGroup
              key={heading}
              title={heading}
              pages={pages.filter(({ to }) => to !== "/settings")}
              facts={!anonymous}
            />
          ))}
        </div>
      </div>
    </Page>
  );
}
