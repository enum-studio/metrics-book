import { Download, LoaderCircle } from "lucide-react";

const LABEL = "Download CSV";

const ICON = <Download size={15} aria-hidden="true" />;

/** The download as a button: an icon, named by its tooltip. */
export function CsvButton({
  busy = false,
  disabled = false,
  onClick,
}: {
  /** The file is being prepared. */
  busy?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const label = busy ? "Preparing CSV…" : LABEL;
  return (
    <button
      type="button"
      className="icon-button disabled:cursor-default disabled:opacity-50"
      data-screen-only=""
      data-csv=""
      aria-label={label}
      title={label}
      disabled={disabled || busy}
      onClick={onClick}
    >
      {busy ? (
        <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
      ) : (
        ICON
      )}
    </button>
  );
}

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
