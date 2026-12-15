import { useEffect, useRef, useState, type RefObject } from "react";

/**
 * Text that opens on hover, keyboard focus or tap, and closes on Escape or a
 * tap elsewhere: the handlers for the element that opens it.
 */
export function useReveal<E extends HTMLElement>(): {
  open: boolean;
  ref: RefObject<E | null>;
  handlers: {
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onFocus: () => void;
    onBlur: () => void;
    onClick: () => void;
  };
} {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tapped, setTapped] = useState(false);
  const ref = useRef<E>(null);
  const open = hovered || focused || tapped;
  useEffect(() => {
    if (!open) return;
    const close = () => {
      setHovered(false);
      setFocused(false);
      setTapped(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const onPointer = (event: Event) => {
      if (event.target instanceof Node && ref.current?.contains(event.target))
        return;
      close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);
  return {
    open,
    ref,
    handlers: {
      onMouseEnter: () => {
        setHovered(true);
      },
      onMouseLeave: () => {
        setHovered(false);
      },
      onFocus: () => {
        setFocused(true);
      },
      onBlur: () => {
        setFocused(false);
        setTapped(false);
      },
      onClick: () => {
        setTapped(true);
      },
    },
  };
}
