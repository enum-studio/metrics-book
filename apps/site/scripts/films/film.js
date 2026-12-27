// Draws one moment of a film: render(seconds). FILM is one cut of it, as
// films.py writes it. Every place in a window is given in the capture's own
// pixels, so a mark stays on its number while the view moves.
const ease = (from, to, t) => {
  const x = Math.min(1, Math.max(0, (t - from) / (to - from)));
  return x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2;
};
const mix = (a, b, x) => a + (b - a) * x;
const film = document.querySelector(".film");
const add = (parent, name, html = "") => {
  const node = document.createElement("div");
  node.className = name;
  node.innerHTML = html;
  parent.append(node);
  return node;
};
const show = (node, from, to, t, fade) => {
  const seen =
    (from <= 0 ? 1 : ease(from, from + fade, t)) * (1 - ease(to, to + fade, t));
  node.style.opacity = seen;
  node.style.visibility = seen > 0 ? "visible" : "hidden";
  return seen;
};
const place = (node, [x, y, width, height]) =>
  Object.assign(node.style, {
    left: `${x}px`,
    top: `${y}px`,
    width: `${width}px`,
    height: `${height}px`,
  });

const CURSOR =
  '<svg viewBox="0 0 24 24"><path d="M4 2l15.5 11.2-6.9 1.1 4 7.1-3 1.6-4-7.2L4.7 20.5z" fill="#171b1e" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';

const captions = FILM.captions.map(([text]) => add(film, "cap", text));

// The first window lies on top, so each one fades away over the next.
const windows = FILM.windows
  .map((spec) => ({ spec }))
  .reverse()
  .map((entry) => {
    const { spec } = entry;
    entry.node = add(film, spec.html ? "win term" : "win", spec.html ?? "");
    if (spec.html) return entry;
    entry.images = spec.images.map(([source]) => {
      const image = new Image();
      image.src = source;
      image.style.width = `${spec.size[0]}px`;
      entry.node.append(image);
      return image;
    });
    entry.marks = (spec.marks ?? []).map((mark) => add(entry.node, mark.kind));
    entry.pills = (spec.marks ?? []).map(
      (mark) => mark.pill && add(entry.node, "pill", `<i></i>${mark.pill}`),
    );
    if (spec.clicks) {
      entry.ripple = add(entry.node, "ripple");
      entry.cursor = add(entry.node, "cursor", CURSOR);
    }
    return entry;
  });
const end = add(film, "end", FILM.end);

function capture({ spec, node, images, marks, pills, cursor, ripple }, t) {
  const width = node.clientWidth;
  const height = node.clientHeight;
  let view = spec.view[0].slice(2);
  for (const [from, to, ...next] of spec.view.slice(1)) {
    const moved = ease(from, to, t);
    view = view.map((value, index) => mix(value, next[index], moved));
  }
  const zoom = view[2];
  const left = Math.min(
    0,
    Math.max(width - spec.size[0] * zoom, -view[0] * zoom),
  );
  const top = Math.min(
    0,
    Math.max(height - spec.size[1] * zoom, -view[1] * zoom),
  );
  images.forEach((image, index) => {
    image.style.transform = `translate(${left}px, ${top}px) scale(${zoom})`;
    image.style.opacity =
      index === 0
        ? 1
        : ease(spec.images[index][1], spec.images[index][1] + 0.18, t);
  });
  (spec.marks ?? []).forEach((mark, index) => {
    const pad = mark.pad ?? 0;
    const [x, y, w, h] = mark.box;
    const box = [
      (x - pad) * zoom + left,
      (y - pad) * zoom + top,
      (w + 2 * pad) * zoom,
      (h + 2 * pad) * zoom,
    ];
    place(marks[index], box);
    const gone = 1 - ease(mark.to ?? 999, (mark.to ?? 999) + 0.3, t);
    if (mark.kind === "hl") {
      const drawn = ease(mark.from, mark.from + 0.7, t);
      marks[index].style.transform = `scaleX(${drawn})`;
      marks[index].style.opacity = drawn > 0 ? gone : 0;
    } else
      marks[index].style.opacity = ease(mark.from, mark.from + 0.4, t) * gone;
    if (pills[index]) {
      const seen = ease(mark.from + 0.3, mark.from + 0.8, t);
      Object.assign(pills[index].style, {
        left: `${box[0]}px`,
        top: `${box[1] + box[3] + 20 + (1 - seen) * 16}px`,
        opacity: seen * gone,
      });
    }
  });
  if (!spec.clicks) return;
  const steps = spec.clicks.map(([at, x, y]) => [
    at,
    x * zoom + left,
    y * zoom + top,
  ]);
  let [x, y] = [width * 0.86, height * 0.92];
  let press = 0;
  let since = -1;
  let hit = [0, 0];
  steps.forEach(([at, toX, toY], index) => {
    const start = Math.max(at - 1.3, index ? steps[index - 1][0] + 0.25 : 0);
    const moved = ease(start, at - 0.2, t);
    [x, y] = [mix(x, toX, moved), mix(y, toY, moved)];
    press = Math.max(
      press,
      ease(at - 0.1, at, t) - ease(at + 0.03, at + 0.18, t),
    );
    if (t >= at) [since, hit] = [t - at, [toX, toY]];
  });
  Object.assign(cursor.style, {
    left: `${x - 8}px`,
    top: `${y - 4}px`,
    transform: `scale(${1 - 0.16 * press})`,
    opacity:
      ease(steps[0][0] - 1.4, steps[0][0] - 1.2, t) *
      (1 - ease(steps.at(-1)[0] + 0.5, steps.at(-1)[0] + 0.8, t)),
  });
  const grown = Math.min(1, since / 0.45);
  const size = 20 + 90 * grown;
  place(ripple, [hit[0] - size / 2, hit[1] - size / 2, size, size]);
  ripple.style.opacity = since >= 0 && grown < 1 ? 1 - grown : 0;
}

function terminal({ node }, t) {
  for (const line of node.querySelectorAll("[data-type]")) {
    const [from, to] = line.dataset.type.split(" ").map(Number);
    line.dataset.text ??= line.textContent;
    const typed = Math.min(1, Math.max(0, (t - from) / (to - from)));
    line.textContent = line.dataset.text.slice(
      0,
      Math.round(line.dataset.text.length * typed),
    );
    line.classList.toggle("sent", t > to + 0.3);
  }
  for (const line of node.querySelectorAll("[data-at]")) {
    const at = Number(line.dataset.at);
    line.style.opacity = ease(at, at + 0.25, t);
  }
  for (const word of node.querySelectorAll("[data-mark]")) {
    const at = Number(word.dataset.mark);
    word.style.backgroundColor = `rgba(63, 125, 94, ${ease(at, at + 0.4, t)})`;
  }
}

window.render = (t) => {
  captions.forEach((node, index) => {
    const [, from, to] = FILM.captions[index];
    const seen = show(node, from, to, t, 0.28);
    node.style.transform = `translateY(${(1 - seen) * (t < (from + to) / 2 ? 10 : -6)}px)`;
  });
  for (const entry of windows) {
    const { from, to } = entry.spec;
    entry.node.style.visibility =
      t >= from && t < to + 0.4 ? "visible" : "hidden";
    entry.node.style.opacity = 1 - ease(to, to + 0.4, t);
    if (entry.spec.html) terminal(entry, t);
    else capture(entry, t);
  }
  const seen = show(end, FILM.ends, 999, t, 0.5);
  end.style.transform = `translateY(${(1 - seen) * 14}px)`;
};
