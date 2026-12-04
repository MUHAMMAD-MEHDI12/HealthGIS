declare module 'shpjs' {
  import type { FeatureCollection } from 'geojson';
  const shp: (input: ArrayBuffer | string) => Promise<FeatureCollection | FeatureCollection[]>;
  export default shp;
}
