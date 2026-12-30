"""Turns a story, one JSON file in apps/site/src/films/, into a film's shots.

A story is a film without a screen capture: a post's or a glossary word's own
example, told in captions over a terminal, a table, bars, cards, steps or a
timeline. Nobody sets a time in it: each beat stays as long as its new words
take to read. See "Tell a post as a film" in apps/site/AGENTS.md.
"""

from __future__ import annotations

import html
import json
import re
from pathlib import Path
from typing import Any

from art import draw as drawing

HERE = Path(__file__).resolve().parent
STORIES = HERE.parents[1] / "src/films"
Scene = dict[str, Any]
# The stills of the product films, whose shots are in shots.py.
STILLS: dict[str, Scene] = json.loads((HERE / "stills.json").read_text())

# A line of a terminal and how it looks. A `cmd` and an `ask` are typed.
LOOKS = {"cmd", "ask", "out", "code", "dim", "good", "bad", "say", "gap"}
SIGNS = {
    "=": "M4 8.5h16M4 15.5h16",
    "!=": "M4 8.5h16M4 15.5h16M17.5 4L6.5 20",
    ">": "M4 12h15M13 5.5l6.5 6.5-6.5 6.5",
}


def words(text: str) -> int:
    return len(re.findall(r"\w+", text))


class Clock:
    """Hands out the moments of one scene, beat by beat."""

    def __init__(self, start: float) -> None:
        self.now = start
        self.captions: list[tuple[str, float, float]] = []

    def beat(self, beat: Scene, items: list[str], typed: float) -> tuple[float, float]:
        """When this beat's items start to appear, and when its marks do."""
        start = self.now
        first = start + (0.35 if items or typed else 0.0)
        shown = first + typed + 0.28 * max(0, len(items) - 1)
        marks = shown + (0.7 if items or typed else 0.45)
        read = 0.24 * words(beat["cap"]) + 0.13 * sum(words(item) for item in items)
        stay = max(1.9, min(4.6, read)) + (0.7 if beat.get("mark") else 0)
        end = shown + stay + (0.4 if beat.get("bad") or beat.get("cross") else 0)
        self.now = end + beat.get("hold", 0)
        self.captions.append((beat["cap"], start, self.now))
        return first, marks


def dress(text: str, marks: list[tuple[str, str, float]]) -> str:
    """The text as HTML, with each marked piece ready to light up at its time."""
    out = html.escape(text, quote=False)
    for kind, piece, at in marks:
        found = html.escape(piece, quote=False)
        if f">{found}<" in out:
            continue
        # A mark never starts inside a tag that an earlier mark wrote.
        parts = re.split(r"(<[^>]*>)", out)
        for index, part in enumerate(parts):
            if index % 2 == 0 and found in part:
                span = f'<b class="mk" data-{kind}="{at:.2f}">{found}</b>'
                parts[index] = part.replace(found, span, 1)
                break
        out = "".join(parts)
    return out


def lit(scene: Scene, times: list[tuple[float, float]]) -> list[tuple[str, str, float]]:
    found = []
    for beat, (_, at) in zip(scene["beats"], times, strict=True):
        for kind in ("mark", "bad", "cross"):
            found += [(kind, piece, at) for piece in beat.get(kind, [])]
    # The longest first, so a mark on a part doesn't cut one on the whole.
    return sorted(found, key=lambda mark: -len(mark[1]))


def check_marks(scene: Scene, body: str, name: str) -> None:
    for beat in scene["beats"]:
        for kind in ("mark", "bad", "cross"):
            for piece in beat.get(kind, []):
                if f">{html.escape(piece, quote=False)}</b>" not in body:
                    raise SystemExit(f"{name}: nothing to {kind} says {piece!r}")


def line_of(line: Any) -> tuple[str, str]:
    if line == "gap":
        return "gap", ""
    look, text = ("out", line) if isinstance(line, str) else next(iter(line.items()))
    if look not in LOOKS:
        raise SystemExit(f"a line can't be {look!r}: {sorted(LOOKS)}")
    return look, text


def code(scene: Scene, clock: Clock, name: str, cut: str) -> str:
    times, starts = [], []
    for beat in scene["beats"]:
        lines = [line_of(line) for line in beat.get("lines", [])]
        at = clock.now + 0.35
        moments = []
        for look, text in lines:
            if look in ("cmd", "ask"):
                long = min(2.2, 0.25 + len(text) / 34)
                moments.append((at, at + long))
                at += long + 0.45
            else:
                moments.append((at, at))
                at += 0.0 if look == "gap" else 0.22
        typed = max(0.0, at - clock.now - 0.35)
        plain = [text for look, text in lines if look not in ("cmd", "ask", "gap")]
        first, marks = clock.beat(beat, [], typed)
        # Reading time for the lines, on top of the caption's own.
        more = min(3.0, 0.12 * sum(words(text) for text in plain))
        cap, start, end = clock.captions.pop()
        clock.captions.append((cap, start, end + more))
        clock.now += more
        times.append((first, marks))
        starts.append(list(zip(lines, moments, strict=True)))
    marks_all = lit(scene, times)
    body = ""
    for shown in starts:
        for (look, text), (at, to) in shown:
            if look == "gap":
                body += '<div class="ln gap"></div>'
            elif look in ("cmd", "ask"):
                typed_text = html.escape(text, quote=False)
                sign = "<i>$</i>" if look == "cmd" else ""
                body += (
                    f'<div class="ln {look}" data-at="{at - 0.1:.2f}">{sign}'
                    f'<span data-type="{at:.2f} {to:.2f}">{typed_text}</span></div>'
                )
            else:
                dressed = dress(text, marks_all)
                body += f'<div class="ln {look}" data-at="{at:.2f}">{dressed}</div>'
    check_marks(scene, body, name)
    title = html.escape(scene.get("title", "Terminal"), quote=False)
    dots = "<span></span>" * 3
    bar = f'<div class="bar">{dots}<em>{title}</em></div>'
    return f'{bar}<div class="fit code">{body}</div>'


def spread(
    scene: Scene, clock: Clock, key: str, say: Any
) -> tuple[list[tuple[Any, float]], list[tuple[str, str, float]]]:
    """Each beat's items with the moment they appear, and the scene's marks."""
    shown, times = [], []
    for beat in scene["beats"]:
        items = beat.get(key, [])
        first, marks = clock.beat(beat, [say(item) for item in items], 0.0)
        shown += [(item, first + 0.28 * index) for index, item in enumerate(items)]
        times.append((first, marks))
    return shown, lit(scene, times)


def table(scene: Scene, clock: Clock, name: str, cut: str) -> str:
    shown, marks = spread(scene, clock, "rows", " ".join)
    every = {cell for row, _ in shown for cell in row}

    def own(cell: str) -> list[tuple[str, str, float]]:
        # A mark that is a whole cell somewhere lights up only whole cells:
        # the 0 of "HTTP/1.0" isn't the 0 beside it.
        return [mark for mark in marks if mark[1] == cell or mark[1] not in every]

    head = "".join(f"<th>{html.escape(cell)}</th>" for cell in scene["head"])
    body = f"<tr>{head}</tr>"
    for row, at in shown:
        total = ' class="total"' if row[0].startswith("=") else ""
        cells = [row[0].removeprefix("=").strip(), *row[1:]]
        if len(cells) != len(scene["head"]):
            raise SystemExit(f"{name}: {row} has another width than the head")
        body += f'<tr{total} data-at="{at:.2f}">'
        body += "".join(f"<td>{dress(cell, own(cell))}</td>" for cell in cells)
        body += "</tr>"
    check_marks(scene, body, name)
    return f'<div class="fit sheet">{titled(scene)}<table>{body}</table></div>'


def titled(scene: Scene) -> str:
    title = scene.get("title")
    return f"<h3>{html.escape(title, quote=False)}</h3>" if title else ""


def bars(scene: Scene, clock: Clock, name: str, cut: str) -> str:
    """Each bar is [name, size, amount in words, optional look]."""
    shown, marks = spread(scene, clock, "bars", lambda bar: f"{bar[0]} {bar[2]}")
    longest = scene.get("most") or max(bar[1] for bar, _ in shown)
    body = ""
    for bar, at in shown:
        label, size, amount, look = (*bar, "")[:4]
        width = max(0.6, 100 * size / longest)
        body += (
            f'<section class="{look}" data-at="{at:.2f}"><span>{dress(label, marks)}'
            f'</span><div><i style="width:{width:.2f}%" data-grow="{at:.2f}"></i></div>'
            f"<strong>{dress(amount, marks)}</strong></section>"
        )
    check_marks(scene, body, name)
    return f'<div class="fit bars">{titled(scene)}{body}</div>'


def cards(scene: Scene, clock: Clock, name: str, cut: str) -> str:
    """One to three cards, each [label, value, optional look]; `sign` between two."""
    shown, marks = spread(scene, clock, "cards", lambda card: f"{card[0]} {card[1]}")
    body = ""
    for card, at in shown:
        label, value, look = (*card, "")[:3]
        body += (
            f'<section class="{look}" data-at="{at:.2f}"><small>{dress(label, marks)}'
            f"</small><strong>{dress(value, marks)}</strong></section>"
        )
    check_marks(scene, body, name)
    sign = scene.get("sign")
    if sign:
        at = shown[1][1] + 0.6
        body += (
            f'<div class="sign" data-at="{at:.2f}"><svg viewBox="0 0 24 24">'
            f'<path d="{SIGNS[sign]}"/></svg></div>'
        )
    return f'<div class="fit cards n{len(shown)}">{body}</div>'


def steps(scene: Scene, clock: Clock, name: str, cut: str) -> str:
    """Boxes joined by arrows, each [text, optional line under it, optional look]."""
    shown, marks = spread(scene, clock, "steps", lambda step: " ".join(step[:2]))
    body = ""
    for index, (step, at) in enumerate(shown):
        text, under, look = (*step, "", "")[:3]
        arrow = f'<svg viewBox="0 0 24 24"><path d="{SIGNS[">"]}"/></svg>'
        note = f"<small>{dress(under, marks)}</small>" if under else ""
        body += (
            f'<section class="{look}" data-at="{at:.2f}">{arrow if index else ""}'
            f"<div><b>{dress(text, marks)}</b>{note}</div></section>"
        )
    check_marks(scene, body, name)
    return f'<div class="fit steps n{len(shown)}">{body}</div>'


def lanes(scene: Scene, clock: Clock, name: str, cut: str) -> str:
    """What happens side by side in time: each block is [lane, from, to, text, look]."""
    shown, marks = spread(scene, clock, "blocks", lambda block: block[3])
    last = scene.get("most") or max(block[2] for block, _ in shown)
    body = ""
    for lane in scene["lanes"]:
        body += f"<section><span>{html.escape(lane)}</span><div>"
        for block, at in shown:
            who, start, stop, text, look = (*block, "")[:5]
            if who not in scene["lanes"]:
                raise SystemExit(f"{name}: no lane is called {who!r}")
            if who == lane:
                left, width = 100 * start / last, 100 * (stop - start) / last
                body += (
                    f'<p class="{look}" style="left:{left:.2f}%;width:{width:.2f}%"'
                    f' data-at="{at:.2f}" data-grow="{at:.2f}">'
                    f"<em>{dress(text, marks)}</em></p>"
                )
        body += "</div></section>"
    check_marks(scene, body, name)
    return f'<div class="fit lanes">{titled(scene)}{body}</div>'


KINDS = {
    "code": (code, "term"),
    "table": (table, "paper"),
    "bars": (bars, "paper"),
    "lanes": (lanes, "paper"),
    "cards": (cards, "bare"),
    "steps": (steps, "bare"),
}


def names() -> list[str]:
    return sorted(file.stem for file in STORIES.glob("*.json"))


def read(name: str) -> Scene:
    return json.loads((STORIES / f"{name}.json").read_text())


def stamp(name: str, length: float) -> None:
    """The site's page says how long the film is."""
    story = {**read(name), "seconds": round(length)}
    file = STORIES / f"{name}.json"
    file.write_text(json.dumps(story, indent=2, ensure_ascii=False) + "\n")


def shot(name: str, cut: str) -> Scene:
    """The story as film.js draws it."""
    story, clock = read(name), Clock(0.0)
    windows = []
    for scene in story["scenes"]:
        draw, look = KINDS[scene["kind"]]
        start = clock.now
        body = draw(scene, clock, name, cut)
        windows.append({"from": start, "to": clock.now, "html": body, "look": look})
    ends = clock.now
    for window in windows:
        window["to"] -= 0.22
    slash = " " if cut == "wide" else "<br>"
    head, line = story["end"]
    return {
        "length": round(ends + 3.4, 1),
        "ends": ends + 0.1,
        "end": f"<h2>{head}</h2><div>metricsbook.io</div><p>{line}</p>",
        "captions": [
            [html.escape(cap, quote=False).replace(" / ", slash), at, to - 0.25]
            for cap, at, to in clock.captions
        ],
        "windows": windows,
    }


def still(name: str, cut: str) -> Scene:
    """One scene of its own, all of it shown, under the line that says why to look."""
    scene = {**(STILLS[name] if name in STILLS else read(name)["still"])}
    hook = html.escape(scene.pop("hook", ""), quote=False)
    if art := scene.get("art"):
        window = {"from": 0, "to": 900, "html": drawing(art), "look": "bare"}
        return held(window, hook)
    keys = ("lines", "rows", "bars", "cards", "steps", "blocks", "mark", "bad", "cross")
    beat = {"cap": "", **{key: scene.pop(key) for key in keys if key in scene}}
    scene["beats"] = [beat]
    draw, look = KINDS[scene["kind"]]
    body = draw(scene, Clock(0.0), name, cut)
    window = {"from": 0, "to": 900, "html": body, "look": look}
    return held(window, hook)


def held(window: Scene, hook: str) -> Scene:
    return {
        "ends": 999,
        "end": "",
        "captions": [],
        "windows": [window],
        "still": True,
        "hook": hook,
    }
