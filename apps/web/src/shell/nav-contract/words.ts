import { GUIDES_TITLE } from "../../guides/place";
import { SPACE_TITLE } from "../../space/title";

/** The words the navigation writes itself: none of them comes from the api. */
export const WORDS = {
  navigation: "Navigation",
  main: "Main",
  home: "Home",
  brandHome: (name: string) => `${name} home`,
  search: "Search",
  alerts: "Alerts",
  alertsUnread: (unread: number) => `Alerts, ${String(unread)} unread`,
  help: "Help for this page",
  resources: "Resources",
  guides: GUIDES_TITLE,
  overview: "Overview",
  goals: "Goals",
  team: "Team",
  switchTeam: "Switch team",
  allTeams: "All teams",
  space: SPACE_TITLE,
  loose: "Not in a section",
  empty: "Empty",
  /** The compact column shows no heading above the row, so it says whose. */
  emptyOf: (section: string) => `${section}: empty`,
  newSection: "New section",
  showPagesOf: (title: string) => `Show pages of ${title}`,
  countUnavailable: "Number not available",
  /** The hover text of the same mark. */
  countUnavailableTitle: "This number is not available right now",
  backToWorkspace: "Back to workspace",
  settings: "Settings",
  settingsSections: "Settings sections",
  settingsPage: "Settings page",
  openNavigation: "Open the navigation",
  closeNavigation: "Close the navigation",
  expandNavigation: "Expand the navigation",
  collapseNavigation: "Collapse the navigation",
  resizeNavigation: "Resize the navigation",
  resizeHint: "Drag to resize. Double-click to reset.",
} as const;
