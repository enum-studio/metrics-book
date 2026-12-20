import { Download } from "lucide-react";

const LABEL = "Download CSV";

const ICON = <Download size={15} aria-hidden="true" />;

/** The download of a file the server or a data address already holds. */
export function CsvLink({
  href,
  name = "",
  about,
}: {
  href: string;
  name?: string;
  /** Which file, where a screen offers several. */
  about?: string;
}) {
  return (
    <a
      className="icon-button"
      href={href}
      download={name}
      data-screen-only=""
      data-csv=""
      aria-label={about ?? LABEL}
      title={LABEL}
    >
      {ICON}
    </a>
  );
}
