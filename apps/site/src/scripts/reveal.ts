// A block marked data-reveal plays its arrival once a quarter of it is in
// view, or once it fills half the screen, whichever comes first, so a block
// taller than the screen still arrives. Mark small blocks (each tile, not a
// grid of tiles). Until then the block carries .will-reveal, which lets CSS
// hold its parts back; after, it carries .seen. Under prefers-reduced-motion,
// or without this script, the block simply stands as drawn.

const STEPS = Array.from({ length: 21 }, (_, i) => i / 20);

if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
  for (const el of document.querySelectorAll<HTMLElement>("[data-reveal]")) {
    el.classList.add("will-reveal");
    const watch = new IntersectionObserver(
      (entries) => {
        const arrived = entries.some(
          (e) =>
            e.isIntersecting &&
            (e.intersectionRatio >= 0.25 ||
              e.intersectionRect.height >= window.innerHeight / 2),
        );
        if (!arrived) return;
        watch.disconnect();
        el.classList.add("seen");
      },
      { threshold: STEPS },
    );
    watch.observe(el);
  }
}

export {};
