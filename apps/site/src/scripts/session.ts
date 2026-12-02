// Replays the hero's agent session: the request, then each step, one beat
// apart, a pause on the finished session, and again. It plays only while the
// session is in view and the page is visible, and never under
// prefers-reduced-motion. Without this
// script the HTML shows the finished session.

const BEAT = 900;
const HOLD = 6; // beats the finished session stays before it starts over

const session = document.querySelector<HTMLElement>("[data-session]");
if (session && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const parts = [...session.querySelectorAll<HTMLElement>("[data-beat]")];
  const last = parts.length + HOLD;
  // Start on the finished session, so the first thing seen is the whole story.
  let beat = parts.length;
  let timer = 0;
  const draw = () => {
    parts.forEach((part, index) => part.classList.toggle("off", index >= beat));
  };
  const tick = () => {
    beat = beat >= last ? 0 : beat + 1;
    draw();
  };
  let inView = false;
  // It plays while it is in view and the page is visible.
  const play = () => {
    window.clearInterval(timer);
    if (inView && !document.hidden) timer = window.setInterval(tick, BEAT);
  };
  document.addEventListener("visibilitychange", play);
  new IntersectionObserver(
    (entries) => {
      inView = entries.some((e) => e.isIntersecting);
      play();
    },
    { threshold: 0.3 },
  ).observe(session);
}

export {};
