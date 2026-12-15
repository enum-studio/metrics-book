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

Replacing a set needs room for about three times its size while the job runs:
the old set, the new one and the write-ahead log of the new one. Postgres gives
the old set's room back for reuse once its next vacuum has run.

Backups leave both tables out. After a restore they are empty, and the job
fetches the tiles again.

## Who reads the build

A child process of the job reads it, and the worker keeps the database. The
build comes from outside, and the worker runs every other job too, so a host
that answers slowly or a file made to be costly must not hold it. A deadline
inside the same process is checked only when that process gets to it; killing
another process always works. The child streams what it reads over a pipe, so no
tile is written to a disk on the way. `docs/security/threat_model.md` lists what
the worker checks.

## Who is credited

Both sources, on every street map:
[OpenStreetMap](https://openstreetmap.org/copyright), whose Open Database
License requires it, and [Protomaps](https://protomaps.com), which builds the
tiles and gives them away. The words are those of Protomaps' own
[example map](https://docs.protomaps.com/basemaps/maplibre). The index answers them as `credits`, in
the order a map shows them. They stand in a corner of the map as words, in full
screen, pictures and exports too, and under the table that the Markdown export
and `get_page` give. No setting turns them off.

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
  is smaller than one map view. The service reads two tiles at once for
  anonymous readers and two for signed-in ones, so a burst leaves the
  connection pool to data requests and no visitor makes a signed-in reader wait.
- A tile that is read from Postgres waits in memory until its client takes it.
  So at most 32 unsent answers are held for one anonymous address, which lets a
  map view through over one HTTP/2 connection, and 128 over all of them.
- While an admin views as another person, the index leaves a record and an
  allowed tile does not. A refused request still does.
- Tiles are stored as gzip and always sent as they are. HTTP lets a server
  ignore `Accept-Encoding`, and every browser takes gzip. Opening a tile for a
  client that says otherwise would cost memory for no reader we know of.

## What makes this stop being right

- A project needs streets for a whole country. Several GB of tiles do not
  belong in the app database; a range-read archive in object storage does.
- Protomaps stops its public daily builds, or asks projects not to cut
  extracts from them. Point the job at a mirror of our own.
- A tile carries anything from the warehouse. It then needs the dataset
  decision and the audit row.
