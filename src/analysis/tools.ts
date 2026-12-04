import * as turf from '@turf/turf';
import type { Feature, FeatureCollection, Point, Polygon, Position } from 'geojson';
import { RoadGraph, type TravelMode } from './graph';
import { coordsOf, fc, haversine, repPoint } from '../util';

/* ------------------------------------------------------------------ */
/* Service area (network isochrones)                                   */
/* ------------------------------------------------------------------ */

export interface ServiceAreaResult {
  bands: FeatureCollection;
  reachedNodes: number;
  totalNodes: number;
  unreachedFacilities: number;
}

/**
 * Network service areas. Dijkstra is run from every facility at once, then
 * reachable nodes are grouped into time bands and each band is turned into a
 * polygon with a concave hull. Falls back to a convex hull where a band is
 * too sparse for a concave one.
 */
export function serviceArea(
  facilities: FeatureCollection,
  roads: FeatureCollection,
  breaksMinutes: number[],
  mode: TravelMode,
): ServiceAreaResult {
  const graph = new RoadGraph(roads, mode);
  if (graph.size === 0) throw new Error('The road layer produced no routable segments.');

  const sources: number[] = [];
  let unreached = 0;
  for (const f of facilities.features) {
    const p = repPoint(f);
    if (!p) continue;
    const n = graph.nearestNode(p);
    if (n < 0) { unreached++; continue; }
    sources.push(n);
  }
  if (!sources.length) {
    throw new Error('No facility could be snapped to the road network — check that both layers cover the same area.');
  }

  const maxSec = Math.max(...breaksMinutes) * 60;
  const { cost } = graph.dijkstra(sources, maxSec);

  const bands: Feature[] = [];
  let reached = 0;
  for (let i = 0; i < cost.length; i++) if (Number.isFinite(cost[i])) reached++;

  // Build bands from the widest inwards so smaller bands draw on top.
  const sorted = [...breaksMinutes].sort((a, b) => b - a);
  for (const minutes of sorted) {
    const limit = minutes * 60;
    const pts: Feature<Point>[] = [];
    for (let i = 0; i < cost.length; i++) {
      if (cost[i] <= limit) pts.push(turf.point(graph.nodes[i]));
    }
    if (pts.length < 3) continue;
    const hull = concaveOrConvex(turf.featureCollection(pts));
    if (!hull) continue;
    hull.properties = {
      minutes,
      mode,
      label: `${minutes} min ${mode === 'drive' ? 'drive' : 'walk'}`,
      nodes: pts.length,
    };
    bands.push(hull);
  }

  return {
    bands: fc(bands),
    reachedNodes: reached,
    totalNodes: graph.size,
    unreachedFacilities: unreached,
  };
}

function concaveOrConvex(points: FeatureCollection<Point>): Feature | null {
  for (const maxEdge of [1.2, 2, 3.5, 6]) {
    try {
      const h = turf.concave(points, { maxEdge, units: 'kilometers' });
      if (h) return h as Feature;
    } catch { /* try a looser edge */ }
  }
  try {
    const h = turf.convex(points);
    return (h as Feature) ?? null;
  } catch { return null; }
}

/* ------------------------------------------------------------------ */
/* Buffers                                                             */
/* ------------------------------------------------------------------ */

export function multiRingBuffer(
  source: FeatureCollection,
  radiiMetres: number[],
  dissolve: boolean,
): FeatureCollection {
  const out: Feature[] = [];
  const sorted = [...radiiMetres].sort((a, b) => b - a);
  for (const r of sorted) {
    const rings: Feature[] = [];
    for (const f of source.features) {
      if (!f.geometry) continue;
      const b = turf.buffer(f as Feature, r, { units: 'meters' });
      if (b) rings.push(b as Feature);
    }
    if (!rings.length) continue;
    if (dissolve && rings.length > 1) {
      let merged: Feature | null = rings[0];
      for (let i = 1; i < rings.length; i++) {
        try { merged = turf.union(turf.featureCollection([merged, rings[i]] as never)) as Feature; }
        catch { /* keep what merged so far */ }
      }
      if (merged) {
        merged.properties = { radius_m: r, label: `${r} m` };
        out.push(merged);
      }
    } else {
      for (const ring of rings) {
        ring.properties = { ...(ring.properties ?? {}), radius_m: r, label: `${r} m` };
        out.push(ring);
      }
    }
  }
  return fc(out);
}

/* ------------------------------------------------------------------ */
/* Coverage gap                                                        */
/* ------------------------------------------------------------------ */

export interface GapResult {
  grid: FeatureCollection;
  gapCells: number;
  totalCells: number;
  coveredPct: number;
  gapAreaKm2: number;
}

export function coverageGap(
  facilities: FeatureCollection,
  studyArea: FeatureCollection | null,
  thresholdMetres: number,
  cellMetres: number,
): GapResult {
  const facilityPts: Position[] = [];
  for (const f of facilities.features) {
    const p = repPoint(f);
    if (p) facilityPts.push(p);
  }
  if (!facilityPts.length) throw new Error('The facility layer has no usable geometry.');

  const area = studyArea && studyArea.features.length
    ? studyArea
    : fc([turf.bboxPolygon(turf.bbox(facilities)) as Feature]);

  const bbox = turf.bbox(area) as [number, number, number, number];
  const cellKm = cellMetres / 1000;
  const grid = turf.pointGrid(bbox, cellKm, { units: 'kilometers' });

  const cells: Feature[] = [];
  let gaps = 0;
  const half = cellMetres / 2;

  for (const pt of grid.features) {
    const p = pt.geometry.coordinates as Position;
    // keep only cells inside the study area
    let inside = false;
    for (const poly of area.features) {
      if (!poly.geometry) continue;
      if (poly.geometry.type === 'Polygon' || poly.geometry.type === 'MultiPolygon') {
        if (turf.booleanPointInPolygon(p, poly as Feature<Polygon>)) { inside = true; break; }
      }
    }
    if (!inside) continue;

    let nearest = Infinity;
    for (const f of facilityPts) {
      const d = haversine(p, f);
      if (d < nearest) nearest = d;
      if (nearest < thresholdMetres * 0.4) break; // early out — clearly covered
    }

    const isGap = nearest > thresholdMetres;
    if (isGap) gaps++;
    const square = squareAround(p, half);
    square.properties = {
      nearest_m: Math.round(nearest),
      status: isGap ? 'gap' : 'covered',
      gap: isGap ? 1 : 0,
    };
    cells.push(square);
  }

  const total = cells.length;
  const cellAreaKm2 = (cellMetres / 1000) ** 2;
  return {
    grid: fc(cells),
    gapCells: gaps,
    totalCells: total,
    coveredPct: total ? ((total - gaps) / total) * 100 : 0,
    gapAreaKm2: gaps * cellAreaKm2,
  };
}

function squareAround(centre: Position, halfMetres: number): Feature<Polygon> {
  const dLat = halfMetres / 111320;
  const dLon = halfMetres / (111320 * Math.cos((centre[1] * Math.PI) / 180));
  const [x, y] = centre;
  return turf.polygon([[
    [x - dLon, y - dLat],
    [x + dLon, y - dLat],
    [x + dLon, y + dLat],
    [x - dLon, y + dLat],
    [x - dLon, y - dLat],
  ]]) as Feature<Polygon>;
}

/* ------------------------------------------------------------------ */
/* Proximity count                                                     */
/* ------------------------------------------------------------------ */

export function proximityCount(
  targets: FeatureCollection,
  counted: FeatureCollection,
  radiusMetres: number,
): { result: FeatureCollection; withAny: number; mean: number } {
  const others: Position[] = [];
  for (const f of counted.features) {
    const p = repPoint(f);
    if (p) others.push(p);
  }

  const out: Feature[] = [];
  let withAny = 0;
  let sum = 0;

  for (const f of targets.features) {
    const p = repPoint(f);
    if (!p) continue;
    let n = 0;
    let nearest = Infinity;
    for (const o of others) {
      const d = haversine(p, o);
      if (d <= radiusMetres) n++;
      if (d < nearest) nearest = d;
    }
    if (n > 0) withAny++;
    sum += n;
    out.push({
      type: 'Feature',
      geometry: f.geometry,
      properties: {
        ...(f.properties ?? {}),
        count_within: n,
        radius_m: radiusMetres,
        nearest_m: Number.isFinite(nearest) ? Math.round(nearest) : null,
      },
    } as Feature);
  }

  return { result: fc(out), withAny, mean: out.length ? sum / out.length : 0 };
}

/* ------------------------------------------------------------------ */
/* Spatial join / zonal count                                          */
/* ------------------------------------------------------------------ */

export function zonalCount(
  zones: FeatureCollection,
  points: FeatureCollection,
): { result: FeatureCollection; total: number; unassigned: number } {
  const pts: Position[] = [];
  for (const f of points.features) {
    const p = repPoint(f);
    if (p) pts.push(p);
  }

  const assigned = new Set<number>();
  const out: Feature[] = [];

  for (const z of zones.features) {
    if (!z.geometry) continue;
    if (z.geometry.type !== 'Polygon' && z.geometry.type !== 'MultiPolygon') continue;
    let n = 0;
    for (let i = 0; i < pts.length; i++) {
      if (turf.booleanPointInPolygon(pts[i], z as Feature<Polygon>)) {
        n++;
        assigned.add(i);
      }
    }
    let areaKm2 = 0;
    try { areaKm2 = turf.area(z as Feature) / 1e6; } catch { /* leave at 0 */ }
    out.push({
      type: 'Feature',
      geometry: z.geometry,
      properties: {
        ...(z.properties ?? {}),
        point_count: n,
        area_km2: Number(areaKm2.toFixed(3)),
        density_per_km2: areaKm2 > 0 ? Number((n / areaKm2).toFixed(3)) : null,
      },
    } as Feature);
  }

  return { result: fc(out), total: pts.length, unassigned: pts.length - assigned.size };
}

/* ------------------------------------------------------------------ */
/* Kernel density                                                      */
/* ------------------------------------------------------------------ */

export function kernelDensity(
  points: FeatureCollection,
  bandwidthMetres: number,
): { grid: FeatureCollection; max: number } {
  const pts: Position[] = [];
  for (const f of points.features) {
    const p = repPoint(f);
    if (p) pts.push(p);
  }
  if (!pts.length) throw new Error('The point layer has no usable geometry.');

  const pad = bandwidthMetres * 2;
  const bbox = turf.bbox(points) as [number, number, number, number];
  const padLat = pad / 111320;
  const padLon = pad / (111320 * Math.cos(((bbox[1] + bbox[3]) / 2 * Math.PI) / 180));
  const grown: [number, number, number, number] = [
    bbox[0] - padLon, bbox[1] - padLat, bbox[2] + padLon, bbox[3] + padLat,
  ];

  const cellMetres = Math.max(150, bandwidthMetres / 3);
  const grid = turf.pointGrid(grown, cellMetres / 1000, { units: 'kilometers' });

  const h = bandwidthMetres;
  const cells: Feature[] = [];
  let max = 0;

  for (const g of grid.features) {
    const p = g.geometry.coordinates as Position;
    let density = 0;
    for (const q of pts) {
      const d = haversine(p, q);
      if (d > h * 2.5) continue;
      const u = d / h;
      density += Math.exp(-0.5 * u * u); // gaussian kernel
    }
    if (density <= 0.001) continue;
    if (density > max) max = density;
    const square = squareAround(p, cellMetres / 2);
    square.properties = { density: Number(density.toFixed(4)) };
    cells.push(square);
  }

  for (const c of cells) {
    const d = (c.properties as { density: number }).density;
    (c.properties as Record<string, unknown>).intensity = max > 0 ? Number((d / max).toFixed(4)) : 0;
  }

  return { grid: fc(cells), max };
}

/* ------------------------------------------------------------------ */
/* Nearest facility probe                                              */
/* ------------------------------------------------------------------ */

export function nearestFacility(
  click: Position,
  facilities: FeatureCollection,
  nameField: string | null,
): { name: string; distance: number; coord: Position } | null {
  let best: Feature | null = null;
  let bestD = Infinity;
  let bestP: Position | null = null;

  for (const f of facilities.features) {
    const p = repPoint(f);
    if (!p) continue;
    const d = haversine(click, p);
    if (d < bestD) { bestD = d; best = f; bestP = p; }
  }
  if (!best || !bestP) return null;

  const props = (best.properties ?? {}) as Record<string, unknown>;
  const name = String(
    (nameField && props[nameField]) ?? props.name ?? props.NAME ?? props.Name ?? 'Unnamed facility',
  );
  return { name, distance: bestD, coord: bestP };
}

/** Total length in km of a line layer — used for statistics panels. */
export function lineLengthKm(layer: FeatureCollection): number {
  let total = 0;
  for (const f of layer.features) {
    if (!f.geometry) continue;
    const cs = coordsOf(f.geometry);
    for (let i = 1; i < cs.length; i++) total += haversine(cs[i - 1], cs[i]);
  }
  return total / 1000;
}
