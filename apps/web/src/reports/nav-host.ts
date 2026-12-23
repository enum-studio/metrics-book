/*
 * The host of a project's own navigation
 * (docs/specs/2026-12-23-parts-and-templates.md, D4): the SDK's frame with the
 * navigation's plugin and nothing that answers a query, an export or a record.
 * Here because reports/ is where the SPA may import the SDK's host.
 */
import { createHost, type Plugin } from "@holistics/anfra-sdk/host";
import {
  type FrameContent,
  navPlugin,
  type NavFrameHost,
} from "../shell/nav-frame/mount";
import type { Theme } from "../shell/theme";
import { reportTheme } from "./frame-theme";

/** The SDK takes no host without a plugin of this name. This one answers nothing. */
const NO_DATA: Plugin = { name: "core", version: "1.0.0", host: { calls: {} } };

export function mountNav(
  /** The page's own frame, loaded from /nav-frame. */
  outer: HTMLIFrameElement,
  body: HTMLElement,
  /** `navDocument`, with the project's own fonts written into it. */
  definition: string,
  scheme: Theme,
  first: FrameContent,
  asked: NavFrameHost,
) {
  const doc = body.ownerDocument;
  doc.documentElement.style.cssText = "height:100%;margin:0";
  body.style.cssText = "height:100%;margin:0";
  const { plugin, send } = navPlugin(first, asked, outer);
  const host = createHost({
    plugins: [NO_DATA, plugin],
    captureConsole: false,
    theme: reportTheme(scheme),
  });
  const mounted = host.mount({
    container: body,
    definition,
    datasets: {},
    user: {
      id: 0,
      name: "Viewer",
      email: "",
      role: "",
      timezone: "UTC",
      permissions: { canViewGeneratedSql: false, canExportData: false },
    },
    title: "Navigation",
  });
  const { frame } = mounted;
  frame.style.cssText = "display:block;width:100%;height:100%;border:0";
  // Named for a screen reader without a tooltip over the whole navigation.
  frame.setAttribute("aria-label", "Navigation");
  frame.removeAttribute("title");
  // A frame shows the ground behind it only in the scheme of the page around it.
  const paint = (next: Theme) => {
    doc.documentElement.style.colorScheme = next;
  };
  paint(scheme);
  return {
    frame,
    send,
    setTheme(next: Theme) {
      paint(next);
      host.setTheme(reportTheme(next));
    },
    unmount() {
      mounted.unmount();
    },
  };
}
