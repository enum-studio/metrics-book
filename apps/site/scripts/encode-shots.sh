#!/usr/bin/env bash
# Encodes the front page's product screenshots into public/shots/ as AVIF and
# WebP at the widths the page asks for. The sources are 3x PNG captures of the
# demo: <name>.png at 3840x2400 for wide screens and <name>-phone.png at
# 1170x2100 for phones, and stepchart.png, the step chart block at 1092x819
# for the Read page: Last year against the prior year, 364 CSS pixels wide,
# with the legend cropped off. tests is the order lines model's Tests tab and
# access the Customers dataset's Access tab; access-phone.png keeps the app's
# header and starts at the tab row, so the masked Customer email row shows in
# the phone frame. Runs on macOS only: it resizes with sips. It also
# needs cwebp and avifenc (brew install webp libavif).
#
#   apps/site/scripts/encode-shots.sh <folder of PNGs>
set -euo pipefail
src=$1
out=$(cd "$(dirname "$0")/.." && pwd)/public/shots
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$out"
encode() { # <png> <name> <width>
  sips -s format png --resampleWidth "$3" "$1" --out "$tmp/$2-$3.png" > /dev/null
  cwebp -quiet -q 80 -m 6 "$tmp/$2-$3.png" -o "$out/$2-$3.webp"
  avifenc --jobs 4 -q 60 -s 4 "$tmp/$2-$3.png" "$out/$2-$3.avif" > /dev/null
}
for name in overview goals catalog guide tests access; do
  for width in 1280 2560; do encode "$src/$name.png" "$name" "$width"; done
  for width in 390 780; do encode "$src/$name-phone.png" "$name-phone" "$width"; done
done
for width in 460 920; do encode "$src/stepchart.png" stepchart "$width"; done
ls -l "$out"
