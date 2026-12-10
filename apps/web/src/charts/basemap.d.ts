// The two basemap packages ship no types. These name only what the map's
// module uses: a TopoJSON file's default export and topojson-client's
// `feature`, which turns one of its objects into GeoJSON.

declare module "world-atlas/countries-50m.json" {
  const topology: unknown;
  export default topology;
}

declare module "topojson-client" {
  export function feature(topology: unknown, object: unknown): unknown;
}
