#!/usr/bin/env bash
# Encodes the front page's product screenshots into public/shots/ as AVIF and
# WebP at the widths the page asks for, in the light and the dark theme. The
# sources are 3x PNG captures of the public demo, made by capture-shots.py:
# <name>.png at 3840x2400 for wide screens and <name>-phone.png at 1170x2100
# for phones, and stepchart.png, the step chart block at 1092x819 for the Read
# page: Last year against the prior year, 364 CSS pixels wide, with the legend
# cropped off. Each comes again as <name>-dark.png. tests is the order lines
# model's Tests tab and access the Customers dataset's Access tab;
# access-phone.png keeps the app's header and starts at the tab row, so the
# masked Customer email row shows in the phone frame. Runs on macOS only: it
# resizes with sips. It also needs cwebp and avifenc (brew install webp
# libavif).
#
#   apps/site/scripts/encode-shots.sh <folder of PNGs> [name ...]
set -euo pipefail
src=$1
shift
[ $# -gt 0 ] || set -- overview goals catalog guide tests access stepchart
out=$(cd "$(dirname "$0")/.." && pwd)/public/shots
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$out"
encode() { # <png> <name> <width>
  sips -s format png --resampleWidth "$3" "$1" --out "$tmp/$2-$3.png" > /dev/null
  cwebp -quiet -q 80 -m 6 "$tmp/$2-$3.png" -o "$out/$2-$3.webp"
  avifenc --jobs 4 -q 60 -s 4 "$tmp/$2-$3.png" "$out/$2-$3.avif" > /dev/null
}
for theme in "" -dark; do
  for name in "$@"; do
    [ "$name" != stepchart ] || continue
    for width in 1280 2560; do encode "$src/$name$theme.png" "$name$theme" "$width"; done
    for width in 390 780; do encode "$src/$name-phone$theme.png" "$name-phone$theme" "$width"; done
  done
  case " $* " in *" stepchart "*)
    for width in 460 920; do encode "$src/stepchart$theme.png" "stepchart$theme" "$width"; done
    ;;
  esac
done
ls -l "$out"
