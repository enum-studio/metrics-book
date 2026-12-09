# A self-hosted vector basemap for city-scale maps, 9 December 2026

Status: draft, nothing built. The choices D1 to D9 are the spec writer's
recommendations; the open questions at the end are the coordinator's to
decide.

## The goal

A project may supply its own street-level basemap: one PMTiles file cut from
OpenStreetMap for the places it sells in, served by the API from the app's own
origin and drawn with MapLibre GL JS. A project without the file keeps today's
Natural Earth map unchanged. No tile server joins the content policy, and no
reader's viewport, zoom or pan reaches a third party.

The case is a project whose places sit inside a few cities. The map block of
pull request #255 draws Natural Earth's 1:50m countries with ECharts' geo
component (`apps/web/src/charts/geo.ts`, SVG renderer). Zoomed into a city,
its points sit on a bare coastline with no roads or districts.

## What exists

- The basemap is `world-atlas@2.0.2`'s `countries-50m.json`, 756,420 bytes
  ([unpkg](https://unpkg.com/world-atlas@2.0.2/?meta)), in a chunk only a map
  block imports (`apps/web/src/pages/blocks/map/index.tsx`).
- The SPA's policy is `default-src 'self'; script-src 'self'; object-src 'none';
  base-uri 'self'; frame-ancestors 'none'` (`apps/api/src/http/security-headers.ts`).
  `connect-src` and `worker-src` fall back to `'self'`; images to `'self'`.
- PDF, PowerPoint and PNG previews of a page come from `chrome-headless-shell`
  in the jobs lane (`jobs/report_previews.py`), built without Debian's GPU
  drivers (`stack/runner/prepare_chromium.py`), on a host that resolves
  nothing (`--host-resolver-rules=MAP * ~NOTFOUND`).

## Decisions

### D1. The file is declared in git and baked into an image layer

`basemap.yml` in the project declares the source build, the regions, the zoom
range, the attribution, the byte size and the SHA-256 of the produced file.
The file itself never enters git. `mb basemap extract` writes it to
`.metrics_book/basemap/<sha256>.pmtiles` (git-ignored), and `mb build` copies
it into its own layer of the api image, before the project's other files so a
code change does not push it again.

Sizes, published:
- A Berlin bounding box of about 46 by 38 km, z0 to z15, is 84 MB; the city's
  own polygon is 68 MB; z0 to z6 is 813 kB
  ([extract tutorial](https://pyviz-tutorial.readthedocs.io/en/latest/protomaps/extract.html),
  build of 14 May 2025).
- A mostly rural and ocean box of about 17 by 22 km is 2 MB
  ([Simon Willison](https://til.simonwillison.net/gis/pmtiles), October 2023).
- The planet, z0 to z15, is roughly 120 GB
  ([Protomaps downloads](https://docs.protomaps.com/basemaps/downloads)).

Sizes, estimated from those at Berlin's density of about 49 kB per km2:
- one city with a 40 km radius, an 80 by 80 km box at z0 to z15: 150 to 300 MB
  (estimate; the fringe is sparser than Berlin's box);
- five such cities: 0.75 to 1.5 GB (estimate);
- at z0 to z14, about half of each (estimate: Protomaps says only that
  `--maxzoom` shrinks the file).

The budget is a setting (`max_bytes` in `basemap.yml`), 512 MiB by default,
bounded at 2 GiB.

| Option | For | Against |
|---|---|---|
| In git | One source of truth | GitHub blocks files over 100 MiB ([GitHub](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)); each refresh stays in history |
| Git LFS | Versioned with the project | A quota and a second store per host; `mb build` needs LFS; the digest in git already pins it |
| Image layer (chosen) | Deploys, rolls back and lives in the registry with the image; no new mount (rule 10) | The api image grows by the file |
| Operator volume | Image stays small | A manual step per host; a deployment can drift from git |

Reproducible and pinned: Protomaps keeps daily builds for a week and the
latest build of each patch version
([downloads](https://docs.protomaps.com/basemaps/downloads)). `basemap.yml`
names the patch version, and the SHA-256 pins the bytes. A daily build that has
gone cannot be cut again, so the registry image is the durable copy. A refresh
is a new extract, a new digest and a reviewed pull request.

`mb basemap extract` runs `pmtiles extract <build> <out> --region=<regions>
--maxzoom=<z>` ([CLI](https://docs.protomaps.com/pmtiles/cli)) in the
`protomaps/go-pmtiles` image pinned by digest, so nothing is installed on the
host. `--region` takes a GeoJSON FeatureCollection, so several cities make
one file. It has `--dry-run` and `--json` like every command, and writes
`basemap.yml` and the file together or neither. It runs on the developer's
machine; the stack gains no egress.

Stops being right when files pass 2 GiB, or several projects on one host share
one extract: then an operator volume with a digest check at start.

### D2. The API serves byte ranges of one content-addressed file

`GET` and `HEAD /basemap/<sha256>.pmtiles` answer one `Range` with `206`,
`Content-Range`, `Accept-Ranges: bytes`, `ETag: "<sha256>"` and
`Cache-Control: private, max-age=31536000, immutable`. A request without a
range, with several ranges, or over 1 MiB (a setting) gets `416`. Any other
name is `404`. The PMTiles client reads only ranges
([spec v3](https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md)).

The route checks its own credential (rule 2): a session, the anonymous
principal when `ALLOW_ANONYMOUS_ACCESS=1`, or the page renderer's one-role
bearer, which gains this path in its allowlist (`docs/decisions/pages.md`).
The public demo's readers therefore get it, under the demo's caps. The path
stays off the public-paths list, so no one outside can use the host as free
OSM hosting. It carries no warehouse data, so it is not a data request under
rule 5: no Cerbos decision and no `audit_event` row. The API reads the 127-byte
header at start and refuses to serve a file whose size or header disagrees with
`basemap.yml`.

`/api/v1/shell` gains `basemap`: `null`, or the URL, bounds, zoom range and
attribution, so a headless frontend can use the same file. The headless spec's
D2 list of plain fetches gains `/basemap/`.

Rejected: decoding tiles in the API and serving `/{z}/{x}/{y}.mvt`. It makes
the API parse a project-supplied archive on every request. Stops being right
when a CDN must cache tiles by URL.

### D3. The content policy gains one line

`img-src 'self' data: blob:`, which MapLibre needs to decode images
([MapLibre CSP](https://maplibre.org/maplibre-gl-js/docs/)). The worker loads
from the hashed same-origin worker module MapLibre ships, set with
`setWorkerUrl`, so `worker-src` stays `'self'` and no `blob:` worker is
admitted. `connect-src 'self'` and `worker-src 'self'` are written out for
clarity; they change nothing. Every host stays `'self'`.

Stops being right when MapLibre cannot run its worker from a URL.

### D4. OpenStreetMap is credited on the map and in every export

The tiles are an ODbL Produced Work of OpenStreetMap; Protomaps' code is
BSD-3 and its map design CC0 ([basemaps](https://github.com/protomaps/basemaps)).
A Produced Work needs a notice, not share-alike. A plain extract adds no data.
A project that merges its own data into the tiles makes a Derivative Database,
which the ODbL's section 4.4 asks it to offer under the ODbL
([ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)); `mb basemap`
therefore only extracts.

The map shows "© OpenStreetMap" linked to `openstreetmap.org/copyright` in a
corner, visible without interaction
([OSMF attribution guidelines](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines)).
A PDF or PowerPoint prints it beside the map with the URL written out, as the
same guidelines ask. "Protomaps" joins it as the requested courtesy.

### D5. Light and dark styles are generated from the chart roles

`@protomaps/basemaps` builds the style's layers in TypeScript from a flavour
of colours ([basemaps](https://github.com/protomaps/basemaps)). The map block
builds that flavour at draw time from the same computed roles the chart
theme reads (`apps/web/src/charts/theme.ts`), so it follows the brand and the
mode with no JSON to edit:

| Map part | Role |
|---|---|
| land, background | `surface-raised` (land today) |
| water | `--mb-sunken` |
| major and minor roads | `chart-axis`, `chart-grid` |
| boundaries, buildings | `border`, `--mb-sunken` |
| labels and halo | `chart-text` on `surface` |

Points of interest and icons are left out, so no sprite is fetched. Glyphs
are Noto Sans Regular and Medium from `protomaps/basemaps-assets` (SIL OFL)
([assets](https://github.com/protomaps/basemaps-assets)), vendored at a
pinned commit into the web image and served from `'self'`. A test refuses any
`http` URL in the generated style.

### D6. MapLibre GL JS draws a project's basemap; ECharts stays the fallback

| Renderer | KB min+gzip ([bundlephobia](https://bundlephobia.com)) | Verdict |
|---|---|---|
| ECharts plus our own MVT decoding | about 12: `pmtiles` 4.5.0 7.7, `@mapbox/vector-tile` 3.0.0 2.1, `pbf` 5.2.1 2.5 | Smallest, but we would write a tile pyramid, styling and label placement, and SVG slows with a city's roads |
| MapLibre GL JS 6.21.0 (chosen) | 304.7, plus `pmtiles` 7.7 and `@protomaps/basemaps` 5.7.2 6.9 | Native heatmap layer and GeoJSON clustering; reads the style Protomaps generates |
| OpenLayers 10.11.0 | 85.9 for the entry, plus `ol-mapbox-style` 13.11.0 50.9 | The entry figure undercounts the modules a vector map imports (estimate: more) |
| deck.gl 9.4.2 | 551.3; `@deck.gl/geo-layers` alone 229.9 | Built for large overlays, still needs a basemap renderer |

Lazy loading: `import()` loads MapLibre only when a map block draws, the
shell's `basemap` is set and WebGL is available. A page without a map loads
nothing new; a project without a basemap loads today's ECharts chunk. A test
in `apps/web` refuses `maplibre-gl` in any chunk but the map's.

Views: points become a circle layer, heatmap MapLibre's heatmap layer, and
clusters keep `clusterPoints` from `map-layout.ts`, so a metric is still never
added up across places. Tooltips use `Popup.setText`, never HTML. The
comparison map and the list beside it keep their behaviour.

Exports: since Chromium 139, WebGL no longer falls back to SwiftShader without
`--enable-unsafe-swiftshader`
([chromedp](https://chromium.googlesource.com/external/github.com/chromedp/chromedp/+/refs/tags/v0.14.1),
[blink-dev](https://groups.google.com/a/chromium.org/g/blink-dev/c/yhFguWS_3pM)),
and our renderer has no GPU. With no WebGL the block draws the ECharts
Natural Earth map and one sentence saying street detail needs a browser. So
PDF, PowerPoint and PNG keep working today. Enabling SwiftShader in the render
child is an open question.

Accessibility: the canvas carries the block's label; the list of the top 10
in view stays the accessible equivalent, as now. MapLibre's keyboard pan and
zoom stay on, the attribution control is focusable, and no camera animates
under `prefers-reduced-motion`.

Stops being right when the export renderer needs street detail and SwiftShader
is refused, or ECharts gains vector tiles.

### D7. `mb check` validates the file

The checks read the header and directories with the standard library. Each
refusal carries `code`, `field`, the measured value, the rule and a
`suggestion` that would pass.

| Code | Field | Rule | Suggestion |
|---|---|---|---|
| `basemap.file_missing` | `sha256` | the declared file exists | `mb basemap extract`, or remove `basemap.yml` |
| `basemap.digest_mismatch` | `sha256` | the file hashes to the declared digest | extract again, or commit the measured digest |
| `basemap.not_pmtiles_v3` | `file` | magic `PMTiles`, version 3, a clustered archive whose directories parse | extract with the pinned `go-pmtiles` |
| `basemap.not_vector` | `file` | tile type MVT (`0x01`) | use the Protomaps vector build |
| `basemap.too_large` | `bytes` | at most `max_bytes` | `--maxzoom 14`, or fewer regions |
| `basemap.zoom_range` | `minzoom`, `maxzoom` | the header's range equals the declared one, at most z15 | the header's range |
| `basemap.attribution_missing` | `attribution` | it names OpenStreetMap | `© OpenStreetMap` |
| `basemap.bounds_miss_points` | `regions` | the header's bounds hold every point a map block can show | a region around the points outside, with their count and one example |

Bounds are measured only where the data is known: when the local warehouse
holds the model of a map block's points. Otherwise `--json` reports
`bounds: not_measured` with the reason, and `mb verify` measures it read-only
after deploy. A point outside the bounds still draws; it sits on Natural
Earth's land, not on streets.

### D8. An optional file, not a breaking change

The project format gains `basemap.yml` and its JSON Schema; `format` stays 3,
and no `mb upgrade` migration is needed. Without the file, `shell.basemap` is
`null` and every map draws Natural Earth exactly as now. The ecommerce
template ships no basemap. `mb basemap extract|show|check` and the project's
`AGENTS.md` managed block document it.

### D9. The bundled world stays under the city tiles

An extract holds nothing outside its regions at any zoom. MapLibre draws the
bundled Natural Earth countries as a GeoJSON source beneath the PMTiles
layers, so zooming out still shows the world, not floating city squares.

## Threat model delta

A project-supplied binary now reaches readers' browsers. It is parsed by the
PMTiles client and MapLibre's worker, both pinned, from a file a reviewed pull
request declared by digest and `mb check` validated. The API parses only its
127-byte header and serves single bounded ranges of a content-addressed name,
so a large or malformed file cannot exhaust it. Every fetch, worker, glyph
and tile is same-origin; the content policy adds only `data:` and `blob:`
images. No viewport, zoom or point leaves the origin, and map text reaches the
DOM only as text. The route is credential-checked, so it is no open download.
`docs/security/threat_model.md` gains the project basemap as an input.

## Open questions

1. Default zoom: z14 (about half the size, streets but fewer buildings) or z15?
2. Export street detail: enable SwiftShader in the render child after a
   security review, or keep the Natural Earth fallback in PDFs?
3. Glyphs: Noto Sans as vendored, or SDF glyphs generated from the brand font?
4. Does the public demo get a basemap for its sample places, within its caps?
5. The URL pattern of Protomaps' kept patch-version builds was not verified;
   `mb basemap extract` needs it pinned.
6. Image layer by default, or the operator volume once a project passes 1 GiB?
