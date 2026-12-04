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
 * Network service areas (drive/walk-time isochrones).
 *
 * Dijkstra runs from every facility at once. For each time break the reachable
 * sub-network is extracted as line work — including the partially-traversed
 * tail of each edge where the budget runs out mid-segment, which is what gives
 * an isochrone its characteristic spikes along roads. That line work is then
 * buffered and dissolved into a service-area polygon, and successive bands are
 * differenced so they nest as true rings rather than stacked overlaps.
 */
export function serviceArea(
  facilities: FeatureCollection,
  roads: FeatureCollection,
  breaksMinutes: number[],
  mode: TravelMode,
  smoothingMetres = 150,
  progress?: (m: string) => void,
  exact = false,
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

  const ascending = [...new Set(breaksMinutes)].sort((a, b) => a - b);
  const maxSec = ascending[ascending.length - 1] * 60;
  const { cost } = graph.dijkstra(sources, maxSec);

  let reached = 0;
  for (let i = 0; i < cost.length; i++) if (Number.isFinite(cost[i])) reached++;

  const bands = networkBands(
    graph, cost, ascending.map((m) => m * 60), smoothingMetres, 'cost',
    (limit, lower, index, count) => ({
      minutes: Math.round(limit / 60),
      from_minutes: Math.round(lower / 60),
      band_index: index,
      band_count: count,
      mode,
      label: lower > 0 ? `${Math.round(lower / 60)}–${Math.round(limit / 60)} min` : `0–${Math.round(limit / 60)} min`,
      travel: mode === 'drive' ? 'Drive time' : 'Walk time',
    }),
    progress,
    exact,
  );

  return {
    bands: fc(bands),
    reachedNodes: reached,
    totalNodes: graph.size,
    unreachedFacilities: unreached,
  };
}

/**
 * Nested bands over any per-node cost array — travel seconds for an isochrone,
 * network metres for a diffusion front. `limits` must ascend; the result is
 * ordered outermost-first so a renderer paints inner bands on top.
 */
export function networkBands(
  graph: RoadGraph,
  costs: Float64Array,
  limits: number[],
  smoothingMetres: number,
  metric: 'cost' | 'len',
  props: (limit: number, lower: number, index: number, count: number) => Record<string, unknown>,
  progress?: (m: string) => void,
  exact = false,
): Feature[] {
  // Each band buffers only the line work that is new to it, so the innermost
  // area is not re-buffered once per band.
  //
  // Those increments already tile the reachable area: painting them outermost
  // first gives nested bands on screen without a single boolean operation.
  // union and difference are the slowest step by far on a dense network — they
  // are what used to lock the tab — so they run only when `exact` asks for
  // topologically clean, non-overlapping rings for export.
  const bands: Feature[] = [];
  let cumulative: Feature | null = null;

  for (let i = 0; i < limits.length; i++) {
    progress?.(`Building band ${i + 1} of ${limits.length}…`);
    const lower = i > 0 ? limits[i - 1] : 0;
    const segments = bandSegments(graph, costs, lower, limits[i], metric);
    const grown = segments.length ? bufferSegments(segments, smoothingMetres) : null;
    if (!grown) continue;

    let ring: Feature = grown;
    if (exact) {
      progress?.(`Cleaning band ${i + 1} of ${limits.length}…`);
      if (cumulative) {
        try { ring = (turf.difference(turf.featureCollection([grown, cumulative] as never)) as Feature) ?? grown; }
        catch { /* keep the unclipped band */ }
      }
      try {
        cumulative = cumulative
          ? ((turf.union(turf.featureCollection([cumulative, grown] as never)) as Feature) ?? grown)
          : grown;
      } catch { cumulative = grown; }
    }

    if (!ring.geometry) continue;
    ring.properties = props(limits[i], lower, i, limits.length);
    bands.push(ring);
  }

  // Outermost first so a renderer paints inner bands on top.
  bands.reverse();
  return bands;
}

/**
 * Line work that becomes reachable between `lower` and `upper`.
 *
 * A segment belongs here when both ends are reachable by `upper` but it was not
 * already wholly inside `lower`. Edges where the budget runs out mid-segment
 * are cut at the exact fraction reached — that partial tail is what gives an
 * isochrone its crenellated, network-following edge.
 */
function bandSegments(
  graph: RoadGraph,
  cost: Float64Array,
  lower: number,
  upper: number,
  metric: 'cost' | 'len',
): Position[][] {
  const segments: Position[][] = [];
  const seen = new Set<number>();
  const n = graph.adj.length;

  for (let u = 0; u < n; u++) {
    const cu = cost[u];
    if (!Number.isFinite(cu) || cu > upper) continue;

    for (const e of graph.adj[u]) {
      const cv = cost[e.to];

      if (Number.isFinite(cv) && cv <= upper) {
        const reach = Math.max(cu, cv);
        if (reach <= lower) continue; // already covered by an inner band
        const key = u < e.to ? u * n + e.to : e.to * n + u;
        if (seen.has(key)) continue;
        seen.add(key);
        segments.push([graph.nodes[u], graph.nodes[e.to]]);
        continue;
      }

      const remaining = upper - cu;
      const step = metric === 'len' ? e.len : e.cost;
      if (remaining <= 0 || step <= 0) continue;
      const f = Math.min(1, remaining / step);
      if (f < 0.02) continue;
      const a = graph.nodes[u];
      const b = graph.nodes[e.to];
      segments.push([a, [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]]);
    }
  }
  return segments;
}

function bufferSegments(segments: Position[][], smoothingMetres: number): Feature | null {
  try {
    let lines: Feature = turf.multiLineString(segments) as Feature;

    // Detail finer than half the buffer distance is swallowed by the buffer, so
    // removing it first costs nothing visible and saves real time.
    if (segments.length > 400) {
      const tolDeg = Math.max(40, smoothingMetres) / 2 / 111320;
      try { lines = turf.simplify(lines, { tolerance: tolDeg, highQuality: false, mutate: true }) as Feature; }
      catch { /* keep the unsimplified line work */ }
    }

    const poly = turf.buffer(lines, Math.max(40, smoothingMetres), { units: 'meters', steps: 6 });
    return (poly as Feature) ?? null;
  } catch {
    return null;
  }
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
