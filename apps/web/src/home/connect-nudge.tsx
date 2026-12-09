import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Link2 } from "lucide-react";
import { connectionsQuery } from "../admin/data";

/**
 * Until a person has connected an app, Home says they can ask about the
 * numbers from Claude, ChatGPT or the command line, and links to the steps.
 * It shows nothing while the read is pending or failed: Home does not wait.
 */
export function ConnectNudge() {
  const { data } = useQuery(connectionsQuery(true));
  if (data === undefined || data.connections.length > 0) return null;
  return (
    <section
      className="panel mt-6 flex flex-wrap items-center justify-between gap-3"
      aria-labelledby="home-connect"
      data-home-connect
    >
      <div className="min-w-0">
        <h2 id="home-connect" className="section-title flex items-center gap-2">
          <Link2 size={16} aria-hidden="true" />
          Ask about your numbers from Claude or ChatGPT
        </h2>
        <p className="page-note">
          Connect an AI assistant, your editor or the command line in a few
          clicks. It sees only what you may see.
        </p>
      </div>
      <Link
        to="/settings/connections"
        hash="connect"
        className="mb-button primary shrink-0"
      >
        Connect an app
      </Link>
    </section>
  );
}
