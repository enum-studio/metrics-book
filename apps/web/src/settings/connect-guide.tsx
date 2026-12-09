import { type ReactNode, useState } from "react";
import { CopyValue } from "../shell/page";

/** One step: what to do, and the value to copy for it, if any. */
type Step = { text: ReactNode; copy?: { label: string; value: string } };

type Client = {
  id: string;
  label: string;
  /** Who can use it, when not everyone can. */
  note?: string;
  steps: (origin: string) => Step[];
};

const mcpUrl = (origin: string) => `${origin}/api/mcp`;
const copyUrl = (origin: string) => ({
  label: "MCP URL",
  value: mcpUrl(origin),
});
const allow =
  "Sign in to Metrics Book when it asks, check the app's name, and press Allow.";

/**
 * Each client's own click path, as its maker documents it. The connector is
 * the same for all of them: the MCP URL, OAuth sign-in and Allow. Only the
 * command line signs in with a device code.
 */
const CLIENTS: readonly Client[] = [
  {
    id: "claude",
    label: "Claude",
    note: "claude.ai, Claude Desktop and Cowork. On Team and Enterprise, an owner adds it once in Organization settings, Connectors, choosing Add, Custom, then Web; everyone else finds it under Customize, Connectors and presses Connect.",
    steps: (origin) => [
      {
        text: "In Claude, open Customize, then Connectors. Press +, then Add custom connector.",
      },
      {
        text: "Paste the MCP URL and press Continue.",
        copy: copyUrl(origin),
      },
      {
        text: "Keep the name and the detected sign-in method, OAuth, with the OAuth client Claude chose. Press Add.",
      },
      { text: `Press Connect. ${allow}` },
    ],
  },
  {
    id: "chatgpt",
    label: "ChatGPT",
    note: "ChatGPT Business, Enterprise and Edu, on the web. An admin may need to let you create plugins first.",
    steps: (origin) => [
      {
        text: "In ChatGPT, open Plugins, press +, then Add custom MCP server.",
      },
      {
        text: "Name it Metrics Book and paste the MCP URL as the Server URL under Connection.",
        copy: copyUrl(origin),
      },
      {
        text: "Choose OAuth for authentication, tick I understand and want to continue, and press Create as a plugin.",
      },
      { text: `Install the plugin. ${allow}` },
      { text: "In a chat, type @ and choose Metrics Book." },
    ],
  },
  {
    id: "claude-code",
    label: "Claude Code",
    steps: (origin) => [
      {
        text: "Add the server in a terminal.",
        copy: {
          label: "Command",
          value: `claude mcp add --transport http metrics-book ${mcpUrl(origin)}`,
        },
      },
      {
        text: "In Claude Code, type /mcp, choose metrics-book and press Authenticate.",
      },
      { text: allow },
    ],
  },
  {
    id: "cursor",
    label: "Cursor",
    steps: (origin) => [
      {
        text: "In Cursor Settings, open MCP and add a new server with this entry.",
        copy: {
          label: "mcp.json entry",
          value: JSON.stringify(
            { mcpServers: { "metrics-book": { url: mcpUrl(origin) } } },
            null,
            2,
          ),
        },
      },
      { text: `Press Connect beside metrics-book. ${allow}` },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    steps: (origin) => [
      {
        text: "Add the server in a terminal.",
        copy: {
          label: "Command",
          value: `codex mcp add metrics-book --url ${mcpUrl(origin)}`,
        },
      },
      {
        text: "Sign in.",
        copy: { label: "Command", value: "codex mcp login metrics-book" },
      },
      { text: allow },
    ],
  },
];

const CLI: Client = {
  id: "cli",
  label: "Command line",
  note: "The Metrics Book CLI signs in with a code you confirm in the browser.",
  steps: (origin) => [
    {
      text: "Install the CLI once.",
      copy: { label: "Command", value: "uv tool install metrics-book" },
    },
    {
      text: "Sign in. Your browser opens a page with a code: check it matches the one in your terminal and approve.",
      copy: { label: "Command", value: `mb login --url ${origin} --web` },
    },
  ],
};

/**
 * How to connect an AI assistant or the command line, step by step for each
 * client, with the values to copy. The demo's preview draws it without them.
 */
export function ConnectApp({ readOnly = false }: { readOnly?: boolean }) {
  const all = [...CLIENTS, CLI];
  const [chosen, setChosen] = useState(all[0]?.id ?? "");
  const client = all.find((each) => each.id === chosen) ?? all[0];
  if (client === undefined) return null;
  const origin = location.origin;
  return (
    <section
      id="connect"
      className="panel grid gap-4"
      aria-labelledby="connect-another"
    >
      <div className="grid gap-1">
        <h2 id="connect-another" className="section-title">
          Connect an app
        </h2>
        <p className="page-note">
          Ask about your numbers from Claude, ChatGPT or your editor, or work
          from the command line. Each app sees only what you may see.
        </p>
      </div>
      <div
        role="tablist"
        aria-label="App"
        className="mb-segmented max-w-full flex-wrap self-start"
      >
        {all.map((each) => (
          <button
            key={each.id}
            id={`connect-tab-${each.id}`}
            type="button"
            role="tab"
            aria-selected={each.id === client.id}
            aria-controls="connect-steps"
            onClick={() => {
              setChosen(each.id);
            }}
          >
            {each.label}
          </button>
        ))}
      </div>
      <div
        id="connect-steps"
        role="tabpanel"
        aria-labelledby={`connect-tab-${client.id}`}
        className="grid min-w-0 gap-3"
      >
        {client.note !== undefined && (
          <p className="page-note">{client.note}</p>
        )}
        <ol className="grid min-w-0 gap-3">
          {client.steps(origin).map((step, index) => (
            <li key={index} className="flex min-w-0 gap-3">
              <span
                aria-hidden="true"
                className="grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-meta font-medium"
              >
                {index + 1}
              </span>
              <div className="grid min-w-0 flex-1 gap-2 pt-0.5">
                <span>{step.text}</span>
                {step.copy !== undefined && !readOnly && (
                  <CopyValue
                    label={step.copy.label}
                    value={step.copy.value}
                    showLabel={false}
                  />
                )}
              </div>
            </li>
          ))}
        </ol>
        <p className="page-note">
          {client.id === CLI.id
            ? "If a command says your sign-in has ended, run mb login again."
            : "The app stays connected for up to 30 days, even after you sign out here. When it asks you to reconnect, press Reconnect and sign in again. Disconnect it below at any time."}
        </p>
      </div>
    </section>
  );
}
