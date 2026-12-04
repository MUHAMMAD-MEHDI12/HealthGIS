import * as turf from '@turf/turf';
import type { Feature, FeatureCollection, Polygon, Position } from 'geojson';
import { fc, haversine, repPoint } from '../util';
import { areaM2 } from './projection';

/**
 * Outbreak analysis.
 *
 * John Snow's 1854 argument had two parts: assign each death to the pump it was
 * nearest *along the streets*, and show the excess around one pump was far
 * larger than chance would produce. Both parts are here — nearest-source
 * assignment, and a Kulldorff spatial scan with a Monte Carlo p-value in place
 * of his hand-drawn comparison.
 */

/* ------------------------------------------------------------------ */
/* Thiessen / Voronoi catchments                                       */
/* ------------------------------------------------------------------ */

export function thiessen(sources: FeatureCollection, padKm = 5): FeatureCollection {
  const pts: Feature[] = [];
  for (const f of sources.features) {
    const p = repPoint(f);
    if (p) pts.push(turf.point(p, f.properties ?? {}) as Feature);
  }
  if (pts.length < 2) throw new Error('Thiessen polygons need at least two source points.');

  const b = turf.bbox(fc(pts)) as [number, number, number, number];
  const padLat = padKm / 111.32;
  const padLon = padKm / (111.32 * Math.cos((((b[1] + b[3]) / 2) * Math.PI) / 180));
  const box: [number, number, number, number] = [b[0] - padLon, b[1] - padLat, b[2] + padLon, b[3] + padLat];

  const cells = turf.voronoi(turf.featureCollection(pts as never), { bbox: box }) as FeatureCollection;
  const out: Feature[] = [];
  cells.features.forEach((cell, i) => {
    if (!cell?.geometry) return;
    const src = pts[i];
    out.push({
      type: 'Feature',
      geometry: cell.geometry,
      properties: { ...(src.properties ?? {}), source_index: i },
    } as Feature);
  });
  return fc(out);
}

/* ------------------------------------------------------------------ */
/* Case to source assignment — the Broad Street method                 */
/* ------------------------------------------------------------------ */

export interface AssignmentResult {
  cases: FeatureCollection;
  sources: FeatureCollection;
  topSourceName: string;
  topSourceShare: number;
  totalCases: number;
}

export function assignCasesToSources(
  cases: FeatureCollection,
  sources: FeatureCollection,
  nameField: string | null,
  weightField: string | null,
): AssignmentResult {
  const src: Array<{ p: Position; f: Feature; name: string; count: number; weight: number }> = [];
  sources.features.forEach((f, i) => {
    const p = repPoint(f);
    if (!p) return;
    const props = (f.properties ?? {}) as Record<string, unknown>;
    const name = String((nameField && props[nameField]) ?? props.name ?? `Source ${i + 1}`);
    src.push({ p, f, name, count: 0, weight: 0 });
  });
  if (!src.length) throw new Error('The source layer has no usable points.');

  const outCases: Feature[] = [];
  let total = 0;

  for (const f of cases.features) {
    const p = repPoint(f);
    if (!p) continue;
    const props = (f.properties ?? {}) as Record<string, unknown>;
    const w = weightField ? Number(props[weightField]) : 1;
    const weight = Number.isFinite(w) && w > 0 ? w : 1;

    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < src.length; i++) {
      const d = haversine(p, src[i].p);
      if (d < bestD) { bestD = d; best = i; }
    }
    src[best].count += 1;
    src[best].weight += weight;
    total += weight;

    outCases.push({
      type: 'Feature',
      geometry: f.geometry,
      properties: {
        ...props,
        assigned_source: src[best].name,
        source_index: best,
        distance_m: Math.round(bestD),
        cases: weight,
      },
    } as Feature);
  }

  const outSources: Feature[] = src.map((s, i) => ({
    type: 'Feature',
    geometry: s.f.geometry,
    properties: {
      ...(s.f.properties ?? {}),
      source_name: s.name,
      source_index: i,
      assigned_cases: s.weight,
      share_pct: total > 0 ? Number(((s.weight / total) * 100).toFixed(2)) : 0,
    },
  } as Feature));

  const top = [...src].sort((a, b) => b.weight - a.weight)[0];
  return {
    cases: fc(outCases),
    sources: fc(outSources),
    topSourceName: top.name,
    topSourceShare: total > 0 ? (top.weight / total) * 100 : 0,
    totalCases: total,
  };
}

/* ------------------------------------------------------------------ */
/* Clark–Evans nearest neighbour index                                 */
/* ------------------------------------------------------------------ */

export interface NniResult {
  n: number;
  observed: number;
  expected: number;
  ratio: number;
  z: number;
  p: number;
  verdict: string;
  areaKm2: number;
  hull: Feature;
}

export function nearestNeighbourIndex(points: FeatureCollection, boundary: FeatureCollection | null): NniResult {
  const pts: Position[] = [];
  for (const f of points.features) {
    const p = repPoint(f);
    if (p) pts.push(p);
  }
  if (pts.length < 3) throw new Error('Need at least three points.');

  const hull = (boundary && boundary.features.length
    ? (boundary.features[0] as Feature)
    : (turf.convex(points as never) as Feature | null));
  if (!hull) throw new Error('Could not establish a study area.');

  const area = areaM2(hull);
  if (area <= 0) throw new Error('The study area has zero area.');

  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    let nearest = Infinity;
    for (let j = 0; j < pts.length; j++) {
      if (i === j) continue;
      const d = haversine(pts[i], pts[j]);
      if (d < nearest) nearest = d;
    }
    sum += nearest;
  }

  const n = pts.length;
  const observed = sum / n;
  const density = n / area;
  const expected = 0.5 / Math.sqrt(density);
  const se = 0.26136 / Math.sqrt(n * density);
  const z = (observed - expected) / se;
  const p = 2 * (1 - normalCdf(Math.abs(z)));

  const verdict =
    p > 0.05 ? 'Random — no significant pattern'
    : z < 0 ? 'Clustered'
    : 'Dispersed';

  return {
    n, observed, expected, ratio: observed / expected, z, p, verdict,
    areaKm2: area / 1e6, hull,
  };
}

function normalCdf(x: number): number {
  // Abramowitz & Stegun 7.1.26
  const t = 1 / (1 + 0.2316419 * x);
  const d = 0.3989422804014327 * Math.exp(-0.5 * x * x);
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return 1 - d * poly;
}

/* ------------------------------------------------------------------ */
/* Kulldorff spatial scan statistic                                    */
/* ------------------------------------------------------------------ */

export interface ScanResult {
  cluster: Feature | null;
  radiusM: number;
  casesInside: number;
  expectedInside: number;
  relativeRisk: number;
  logLikelihood: number;
  pValue: number;
  simulations: number;
  totalCases: number;
  totalPopulation: number;
}

/**
 * Circular scan over candidate centres. For each circle the Poisson
 * log-likelihood ratio of the case rate inside against outside is computed; the
 * largest is the most likely cluster. Significance comes from Monte Carlo
 * replications that scatter the same number of cases across the population at
 * random.
 */
export function spatialScan(
  cases: FeatureCollection,
  population: FeatureCollection,
  popField: string | null,
  maxPopFraction = 0.5,
  simulations = 99,
  onProgress?: (msg: string) => void,
): ScanResult {
  const casePts: Position[] = [];
  for (const f of cases.features) {
    const p = repPoint(f);
    if (p) casePts.push(p);
  }
  const pop: Array<{ p: Position; n: number }> = [];
  for (const f of population.features) {
    const p = repPoint(f);
    if (!p) continue;
    const v = popField ? Number((f.properties as Record<string, unknown>)?.[popField]) : 1;
    pop.push({ p, n: Number.isFinite(v) && v > 0 ? v : 1 });
  }
  if (casePts.length < 2) throw new Error('Need at least two case points.');
  if (pop.length < 2) throw new Error('Need at least two population points.');

  const totalCases = casePts.length;
  const totalPop = pop.reduce((a, b) => a + b.n, 0);
  const popCap = totalPop * maxPopFraction;

  // Candidate centres: the population points themselves, capped for speed.
  const stride = Math.max(1, Math.floor(pop.length / 300));
  const centres = pop.filter((_, i) => i % stride === 0);

  // Pre-compute, for each centre, population and case points ordered by distance.
  const rings = centres.map((c) => {
    const popD = pop.map((q) => ({ d: haversine(c.p, q.p), n: q.n })).sort((a, b) => a.d - b.d);
    const caseD = casePts.map((q) => haversine(c.p, q)).sort((a, b) => a - b);
    return { centre: c.p, popD, caseD };
  });

  onProgress?.('Scanning for clusters…');
  const observed = scanOnce(rings, totalCases, totalPop, popCap, (ring, radius) =>
    countSorted(ring.caseD, radius));

  if (!observed) {
    return {
      cluster: null, radiusM: 0, casesInside: 0, expectedInside: 0, relativeRisk: 0,
      logLikelihood: 0, pValue: 1, simulations, totalCases, totalPopulation: totalPop,
    };
  }

  // Monte Carlo: redistribute cases across population, proportional to size.
  const cum: number[] = [];
  let acc = 0;
  for (const q of pop) { acc += q.n; cum.push(acc); }

  let beaten = 0;
  for (let s = 0; s < simulations; s++) {
    if (s % 20 === 0) onProgress?.(`Monte Carlo ${s}/${simulations}…`);
    const simCounts = new Float64Array(pop.length);
    for (let c = 0; c < totalCases; c++) {
      const r = Math.random() * acc;
      let lo = 0, hi = cum.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < r) lo = mid + 1; else hi = mid; }
      simCounts[lo] += 1;
    }
    // Case distances per centre under this replication.
    const simRings = rings.map((ring, idx) => {
      void idx;
      const ds: number[] = [];
      for (let i = 0; i < pop.length; i++) {
        const k = simCounts[i];
        if (!k) continue;
        const d = haversine(ring.centre, pop[i].p);
        for (let j = 0; j < k; j++) ds.push(d);
      }
      ds.sort((a, b) => a - b);
      return { ...ring, caseD: ds };
    });
    const sim = scanOnce(simRings, totalCases, totalPop, popCap, (ring, radius) =>
      countSorted(ring.caseD, radius));
    if (sim && sim.llr >= observed.llr) beaten++;
  }

  const pValue = (beaten + 1) / (simulations + 1);
  const circle = turf.circle(observed.centre, observed.radius / 1000, { steps: 96, units: 'kilometers' }) as Feature;
  circle.properties = {
    cluster: 'most likely',
    radius_m: Math.round(observed.radius),
    cases: observed.cases,
    expected: Number(observed.expected.toFixed(2)),
    relative_risk: Number((observed.cases / observed.expected).toFixed(3)),
    log_likelihood: Number(observed.llr.toFixed(3)),
    p_value: Number(pValue.toFixed(4)),
  };

  return {
    cluster: circle,
    radiusM: observed.radius,
    casesInside: observed.cases,
    expectedInside: observed.expected,
    relativeRisk: observed.cases / observed.expected,
    logLikelihood: observed.llr,
    pValue,
    simulations,
    totalCases,
    totalPopulation: totalPop,
  };
}

interface Ring { centre: Position; popD: Array<{ d: number; n: number }>; caseD: number[] }

function scanOnce(
  rings: Ring[],
  totalCases: number,
  totalPop: number,
  popCap: number,
  casesWithin: (ring: Ring, radius: number) => number,
): { centre: Position; radius: number; cases: number; expected: number; llr: number } | null {
  let best: { centre: Position; radius: number; cases: number; expected: number; llr: number } | null = null;

  for (const ring of rings) {
    let popInside = 0;
    for (let i = 0; i < ring.popD.length; i++) {
      popInside += ring.popD[i].n;
      if (popInside > popCap) break;
      // Only test a radius where it actually changes — at each distinct distance.
      if (i + 1 < ring.popD.length && ring.popD[i + 1].d === ring.popD[i].d) continue;

      const radius = ring.popD[i].d;
      if (radius <= 0) continue;

      const c = casesWithin(ring, radius);
      const e = totalCases * (popInside / totalPop);
      if (c <= e || c === 0) continue;

      const outC = totalCases - c;
      const outE = totalCases - e;
      if (outC <= 0 || outE <= 0) continue;

      const llr = c * Math.log(c / e) + outC * Math.log(outC / outE);
      if (!Number.isFinite(llr)) continue;
      if (!best || llr > best.llr) best = { centre: ring.centre, radius, cases: c, expected: e, llr };
    }
  }
  return best;
}

/** Count of sorted distances not exceeding `radius`. */
function countSorted(sorted: number[], radius: number): number {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= radius) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/* ------------------------------------------------------------------ */
/* Exposure rings around an origin                                     */
/* ------------------------------------------------------------------ */

export function exposureRings(
  origin: Position,
  radiiMetres: number[],
  exposed: FeatureCollection,
  weightField: string | null,
): { rings: FeatureCollection; totalExposed: number } {
  const sorted = [...radiiMetres].sort((a, b) => a - b);
  const targets: Array<{ p: Position; w: number }> = [];
  for (const f of exposed.features) {
    const p = repPoint(f);
    if (!p) continue;
    const v = weightField ? Number((f.properties as Record<string, unknown>)?.[weightField]) : 1;
    targets.push({ p, w: Number.isFinite(v) && v > 0 ? v : 1 });
  }

  const out: Feature[] = [];
  let cumulative = 0;
  let previous: Feature | null = null;

  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    const disc = turf.circle(origin, r / 1000, { steps: 96, units: 'kilometers' }) as Feature;

    let inside = 0;
    for (const t of targets) if (haversine(origin, t.p) <= r) inside += t.w;
    const inBand = inside - cumulative;
    cumulative = inside;

    let ring: Feature = disc;
    if (previous) {
      try { ring = (turf.difference(turf.featureCollection([disc, previous] as never)) as Feature) ?? disc; }
      catch { ring = disc; }
    }
    previous = disc;

    ring.properties = {
      band_index: i,
      band_count: sorted.length,
      radius_m: r,
      from_m: i > 0 ? sorted[i - 1] : 0,
      label: i > 0 ? `${sorted[i - 1]}–${r} m` : `0–${r} m`,
      exposed_in_band: inBand,
      exposed_cumulative: inside,
      area_km2: Number((areaM2(ring) / 1e6).toFixed(3)),
      density_per_km2: Number((inBand / Math.max(0.0001, areaM2(ring) / 1e6)).toFixed(2)),
    };
    out.push(ring);
  }

  return { rings: fc(out), totalExposed: cumulative };
}

/** Points of a layer that fall inside any polygon of a mask. */
export function selectWithin(input: FeatureCollection, mask: FeatureCollection): FeatureCollection {
  const polys = mask.features.filter((f) =>
    f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon'));
  if (!polys.length) throw new Error('The selection layer has no polygons.');

  const out: Feature[] = [];
  for (const f of input.features) {
    const p = repPoint(f);
    if (!p) continue;
    for (const poly of polys) {
      if (turf.booleanPointInPolygon(p, poly as Feature<Polygon>)) { out.push(f); break; }
    }
  }
  return fc(out);
}
