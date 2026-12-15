# Keep the street map's tiles in Postgres

Decided 15 December 2026.

A `map` block's `places` need streets, and a page never loads anything from
another site. The `map_tiles` job therefore cuts the tiles once from a
[Protomaps daily build](https://docs.protomaps.com/basemaps/downloads) of
OpenStreetMap, and the api serves them.

## Where they are kept

They sit in two tables, `map_tile_set` and `map_tile`. The job replaces the
one stored set in one transaction, so a reader never sees half of one.

| Choice | Why not |
|---|---|
| A volume shared by jobs and api | Rule 10 allows no new shared store, and a swap needs its own lock and clean-up. |
| Baked into the project's image | Every build would need the tile host, and moving a place would rebuild the image. |
| A tile server container | One more container and network, for one read by key. |

Measured on 15 December 2026 with the build of 14 December, each with the
world to zoom 5:

| Places | Tiles | Stored | Downloaded | Requests |
|---|---|---|---|---|
| Lisbon | 2,449 | 40.5 MB | not recorded | 32 |
| Lisbon and Porto | 3,179 | 62.2 MB | 67.6 MB | 44 |

The world takes about 15 MB of it, and the country around the two cities about
15.5 MB. Expect 8 to 45 MB for each further city, by its size. Dense areas of
several degrees take far more, which is why `MAP_TILES_MAX_BYTES` (1 GiB) and
1,000,000 tiles bound a set. Both are checked from the archive's directories
before a tile is downloaded.

Backups leave both tables out. After a restore they are empty, and the job
fetches the tiles again.

## What reading one needs

A tile holds public OpenStreetMap data and nothing from the warehouse. The
only fact of the project in it is which places its pages name. So both routes
check the caller's credential, as every route does, but make no Cerbos dataset
decision and write no audit row. A map view reads 5 to 40 tiles, and a row for
each would bury the rows that matter.

- A reader who cannot open a page can still learn the bounds and district
  names of the places it shows. Do not name a place whose location is secret.
- On the public demo a tile counts against the asset allowance (1,200 a
  minute for each address) and stays out of data admission, whose queue of 20
  is smaller than one map view. The service reads two tiles at once, so a
  burst leaves the connection pool to data requests.
- While an admin views as another person, the index leaves a record and an
  allowed tile does not. A refused request still does.
- Tiles are stored as gzip and sent as they are. A client that says it does
  not take gzip gets the tile opened, so no client is refused for it. A
  request without `Accept-Encoding` gets gzip, which HTTP allows.

## What makes this stop being right

- A project needs streets for a whole country. Several GB of tiles do not
  belong in the app database; a range-read archive in object storage does.
- Protomaps stops its public daily builds, or asks projects not to cut
  extracts from them. Point the job at a mirror of our own.
- A tile carries anything from the warehouse. It then needs the dataset
  decision and the audit row.
