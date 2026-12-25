/* The brand at the head of a navigation, and in the phone's top bar. */
import type { NavBrand } from "../nav-contract/types";
import { WORDS } from "../nav-contract/words";
import type { NavHost } from "./host";

export function BrandLink({
  brand,
  compact,
  phone = false,
  mb,
}: {
  brand: NavBrand;
  compact: boolean;
  /** In the top bar: below 480 px only the mark, so the section and buttons fit. */
  phone?: boolean;
  mb: Pick<NavHost, "Link" | "dark">;
}) {
  const logo = mb.dark ? (brand.logo_dark ?? brand.logo) : brand.logo;
  const mark = mb.dark ? (brand.mark_dark ?? brand.mark) : brand.mark;
  const full = phone ? "max-[30rem]:hidden" : "";
  const small = phone ? "hidden max-[30rem]:inline" : "";
  // In the column the logo gives way, so its buttons stay inside at any width.
  const className = `flex h-8 min-w-0 items-center text-ink ${compact ? "rail-head justify-center" : ""} ${phone ? "topbar-logo shrink-0" : ""}`;
  const content =
    logo === undefined || mark === undefined ? (
      compact ? (
        <span className="truncate font-semibold">{brand.name.charAt(0)}</span>
      ) : (
        <>
          <span className={`truncate font-semibold ${full}`}>{brand.name}</span>
          {phone && (
            <span className={`font-semibold ${small}`}>
              {brand.name.charAt(0)}
            </span>
          )}
        </>
      )
    ) : compact ? (
      <img src={mark} alt={brand.name} className="size-6" />
    ) : (
      <>
        <img
          src={logo}
          alt={brand.name}
          className={`h-(--logo-height) w-auto min-w-0 object-contain object-left ${full}`}
        />
        {phone && <img src={mark} alt="" className={`size-6 ${small}`} />}
      </>
    );
  return brand.href === undefined ? (
    <span className={className}>{content}</span>
  ) : (
    <mb.Link
      to="home"
      aria-label={WORDS.brandHome(brand.name)}
      className={className}
    >
      {content}
    </mb.Link>
  );
}
