import proj4 from 'proj4';
import * as turf from '@turf/turf';
import type { Feature, FeatureCollection, Geometry, Position } from 'geojson';

/**
 * Projected geoprocessing.
 *
 * Buffering, gridding and overlay in raw WGS84 degrees distorts with latitude:
 * a 1000 m buffer drawn that way is an ellipse, and its area is wrong. Desktop
 * GIS avoids this by working in a projected CRS, and so do we — the data's own
 * UTM zone, or an azimuthal equidistant projection centred on it when the data
 * spans more than a couple of zones.
 */

export interface Projector {
  code: string;
  label: string;
  forward(p: Position): Position;
  inverse(p: Position): Position;
}

/** Pick a metric CRS that suits the extent of this data. */
export function projectorFor(input: FeatureCollection | FeatureCollection[]): Projector {
  const all = Array.isArray(input) ? input : [input];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

  for (const fcIn of all) {
    if (!fcIn.features.length) continue;
    const [a, b, c, d] = turf.bbox(fcIn) as [number, number, number, number];
    minX = Math.min(minX, a); minY = Math.min(minY, b);
    maxX = Math.max(maxX, c); maxY = Math.max(maxY, d);
  }
  if (!Number.isFinite(minX)) {
    minX = minY = maxX = maxY = 0;
  }

  const lon0 = (minX + maxX) / 2;
  const lat0 = (minY + maxY) / 2;

  const zoneMin = utmZone(minX);
  const zoneMax = utmZone(maxX);

  // Within two UTM zones and clear of the poles, UTM is the right answer.
  if (zoneMax - zoneMin <= 1 && Math.abs(lat0) < 80) {
    const zone = utmZone(lon0);
    const south = lat0 < 0;
    const code = `EPSG:${(south ? 32700 : 32600) + zone}`;
    const def = `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`;
    return makeProjector(code, `UTM zone ${zone}${south ? 'S' : 'N'}`, def);
  }

  // Otherwise an azimuthal equidistant projection centred on the data: distance
  // from the centre is true, which is what accessibility analysis cares about.
  const def = `+proj=aeqd +lat_0=${lat0} +lon_0=${lon0} +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs`;
  return makeProjector('AEQD', `Azimuthal equidistant @ ${lat0.toFixed(2)}, ${lon0.toFixed(2)}`, def);
}

function utmZone(lon: number): number {
  return Math.max(1, Math.min(60, Math.floor((lon + 180) / 6) + 1));
}

function makeProjector(code: string, label: string, def: string): Projector {
  const fwd = proj4('EPSG:4326', def);
  return {
    code,
    label,
    forward: (p) => fwd.forward([p[0], p[1]]) as Position,
    inverse: (p) => fwd.inverse([p[0], p[1]]) as Position,
  };
}

/* ------------------------------------------------------------------ */
/* Geometry transforms                                                 */
/* ------------------------------------------------------------------ */

function mapCoords(coords: unknown, fn: (p: Position) => Position): unknown {
  if (!Array.isArray(coords)) return coords;
  if (typeof coords[0] === 'number') return fn(coords as Position);
  return coords.map((c) => mapCoords(c, fn));
}

export function projectGeometry(g: Geometry, fn: (p: Position) => Position): Geometry {
  if (!g || !('coordinates' in g)) return g;
  return {
    ...g,
    coordinates: mapCoords((g as { coordinates: unknown }).coordinates, fn),
  } as Geometry;
}

export function projectFeature(f: Feature, fn: (p: Position) => Position): Feature {
  return { ...f, geometry: f.geometry ? projectGeometry(f.geometry, fn) : f.geometry };
}

export function projectCollection(fcIn: FeatureCollection, fn: (p: Position) => Position): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: fcIn.features.map((f) => projectFeature(f, fn)),
  } as FeatureCollection;
}

/**
 * Run an operation in projected metres and bring the result back to WGS84.
 * Everything inside `work` is in plain metric coordinates, so turf's planar
 * algorithms give the answer a desktop GIS would.
 */
export function inProjectedSpace<T extends FeatureCollection | Feature | null>(
  inputs: FeatureCollection[],
  work: (projected: FeatureCollection[], proj: Projector) => T,
): { result: T; projector: Projector } {
  const proj = projectorFor(inputs);
  const projected = inputs.map((fcIn) => projectCollection(fcIn, proj.forward));
  const out = work(projected, proj);

  if (out === null) return { result: out, projector: proj };
  if ((out as Feature).type === 'Feature') {
    return { result: projectFeature(out as Feature, proj.inverse) as T, projector: proj };
  }
  return { result: projectCollection(out as FeatureCollection, proj.inverse) as T, projector: proj };
}

/** Geodesic area in m², as turf computes it on the ellipsoid. */
export function areaM2(f: Feature | FeatureCollection): number {
  try { return turf.area(f as Feature); } catch { return 0; }
}
