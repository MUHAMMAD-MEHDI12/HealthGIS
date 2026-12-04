import * as turf from '@turf/turf';
import type { Feature, FeatureCollection, Polygon, Position } from 'geojson';
import type { GeomKind, LayerStyle } from '../types';
import { RoadGraph, type TravelMode } from './graph';
import {
  coverageGap, kernelDensity, multiRingBuffer, proximityCount, serviceArea, zonalCount,
} from './tools';
import { areaM2, projectCollection, projectorFor } from './projection';
import {
  assignCasesToSources, exposureRings, nearestNeighbourIndex,
  selectWithin, spatialScan, thiessen,
} from './outbreak';
import { networkBands } from './tools';
import { fc, fmt, haversine, metresLabel, repPoint } from '../util';

/* ------------------------------------------------------------------ */
/* Parameter and tool contracts                                        */
/* ------------------------------------------------------------------ */

export type Param =
  | { key: string; label: string; type: 'layer'; kinds: GeomKind[]; optional?: boolean; hint?: string }
  | { key: string; label: string; type: 'field'; from: string; numeric?: boolean; optional?: boolean; hint?: string }
  | { key: string; label: string; type: 'number'; default: number; min?: number; max?: number; step?: number; hint?: string }
  | { key: string; label: string; type: 'text'; default: string; hint?: string }
  | { key: string; label: string; type: 'select'; options: [string, string][]; default: string; hint?: string }
  | { key: string; label: string; type: 'boolean'; default: boolean; hint?: string };

export interface ToolOutput {
  layers?: Array<{ name: string; data: FeatureCollection; style?: Partial<LayerStyle> }>;
  stats?: [string, string][];
  message?: string;
}

export interface ToolContext {
  /** Resolved layer data, keyed by parameter name. */
  layer(key: string): FeatureCollection;
  maybeLayer(key: string): FeatureCollection | null;
  layerName(key: string): string;
  num(key: string): number;
  str(key: string): string;
  bool(key: string): boolean;
  field(key: string): string | null;
  progress(message: string): void;
}

export interface Tool {
  id: string;
  name: string;
  group: string;
  description: string;
  params: Param[];
  run(ctx: ToolContext): ToolOutput;
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

const polygonsOf = (input: FeatureCollection): Feature[] =>
  input.features.filter((f) =>
    f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon'));

function unionAll(features: Feature[]): Feature | null {
  if (!features.length) return null;
  let acc: Feature | null = features[0];
  for (let i = 1; i < features.length; i++) {
    if (!acc) break;
    try { acc = turf.union(turf.featureCollection([acc, features[i]] as never)) as Feature | null; }
    catch { /* keep what merged so far */ }
  }
  return acc;
}

const numbersOf = (input: FeatureCollection, field: string): number[] =>
  input.features
    .map((f) => Number((f.properties as Record<string, unknown>)?.[field]))
    .filter((v) => Number.isFinite(v));

/** Gaussian distance decay, as used in enhanced two-step floating catchment. */
const decay = (d: number, d0: number): number => {
  if (d > d0) return 0;
  const beta = 0.5 * (d / d0) ** 2;
  return (Math.exp(-beta) - Math.exp(-0.5)) / (1 - Math.exp(-0.5));
};

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

export const TOOLS: Tool[] = [

  /* ---------------- Health accessibility ---------------- */

  {
    id: 'service-area',
    name: 'Network service area',
    group: 'Health accessibility',
    description: 'Drive or walk-time catchments along the road network, as nested bands.',
    params: [
      { key: 'facilities', label: 'Facility layer', type: 'layer', kinds: ['point'] },
      { key: 'roads', label: 'Road layer', type: 'layer', kinds: ['line'] },
      { key: 'mode', label: 'Travel mode', type: 'select', default: 'drive',
        options: [['drive', 'Drive'], ['walk', 'Walk']] },
      { key: 'breaks', label: 'Time breaks (minutes)', type: 'text', default: '5, 10, 15, 20' },
      { key: 'smoothing', label: 'Detail / smoothing (m)', type: 'number', default: 400, min: 40, step: 50,
        hint: 'How far either side of a reachable road the band extends.' },
    ],
    run(ctx) {
      const breaks = ctx.str('breaks').split(/[,;\s]+/).map(Number).filter((n) => n > 0);
      if (!breaks.length) throw new Error('Enter at least one time break, for example 5, 10, 15.');
      const mode = ctx.str('mode') as TravelMode;
      const res = serviceArea(ctx.layer('facilities'), ctx.layer('roads'), breaks, mode, ctx.num('smoothing'));
      if (!res.bands.features.length) throw new Error('No service area could be built — the network may be too sparse.');

      return {
        layers: [{
          name: `${mode === 'drive' ? 'Drive' : 'Walk'} time — ${ctx.layerName('facilities')}`,
          data: res.bands,
          style: { classField: 'band_index', classRamp: 'gyr', fillOpacity: 0.72, weight: 0.9 },
        }],
        stats: [
          ['Mode', mode === 'drive' ? 'Driving' : 'Walking'],
          ['Breaks', `${breaks.join(', ')} min`],
          ['Facilities routed', String(ctx.layer('facilities').features.length - res.unreachedFacilities)],
          ['Not on network', String(res.unreachedFacilities)],
          ['Network nodes', res.totalNodes.toLocaleString()],
          ['Nodes reached', `${res.reachedNodes.toLocaleString()} (${fmt((res.reachedNodes / res.totalNodes) * 100)}%)`],
        ],
      };
    },
  },

  {
    id: 'network-nearest',
    name: 'Network distance to nearest facility',
    group: 'Health accessibility',
    description: 'For every origin point, the travel time and road distance to its nearest facility, with the route.',
    params: [
      { key: 'origins', label: 'Origin points', type: 'layer', kinds: ['point'], hint: 'Population points, villages, households…' },
      { key: 'facilities', label: 'Facility layer', type: 'layer', kinds: ['point'] },
      { key: 'roads', label: 'Road layer', type: 'layer', kinds: ['line'] },
      { key: 'mode', label: 'Travel mode', type: 'select', default: 'drive',
        options: [['drive', 'Drive'], ['walk', 'Walk']] },
      { key: 'nameField', label: 'Facility name field', type: 'field', from: 'facilities', optional: true },
      { key: 'routes', label: 'Also output route lines', type: 'boolean', default: true },
    ],
    run(ctx) {
      const origins = ctx.layer('origins');
      const facilities = ctx.layer('facilities');
      const mode = ctx.str('mode') as TravelMode;
      const nameField = ctx.field('nameField');

      ctx.progress('Building road graph…');
      const graph = new RoadGraph(ctx.layer('roads'), mode);
      if (!graph.size) throw new Error('The road layer produced no routable segments.');

      const sourceNodes: number[] = [];
      const sourceFeatures: Feature[] = [];
      for (const f of facilities.features) {
        const p = repPoint(f);
        if (!p) continue;
        const n = graph.nearestNode(p);
        if (n < 0) continue;
        sourceNodes.push(n);
        sourceFeatures.push(f);
      }
      if (!sourceNodes.length) throw new Error('No facility could be snapped to the road network.');

      ctx.progress('Routing…');
      const { cost, from, prev, dist } = graph.dijkstra(sourceNodes);

      const points: Feature[] = [];
      const routes: Feature[] = [];
      let unreachable = 0;
      const times: number[] = [];

      for (const f of origins.features) {
        const p = repPoint(f);
        if (!p) continue;
        const node = graph.nearestNode(p, 3000);
        const reachable = node >= 0 && Number.isFinite(cost[node]);
        if (!reachable) unreachable++;

        const sourceIdx = reachable ? from[node] : -1;
        const facility = sourceIdx >= 0 ? sourceFeatures[sourceIdx] : null;
        const facilityName = facility
          ? String(((facility.properties ?? {}) as Record<string, unknown>)[nameField ?? 'name'] ?? 'Unnamed')
          : null;
        const minutes = reachable ? cost[node] / 60 : null;
        if (minutes !== null) times.push(minutes);

        points.push({
          type: 'Feature',
          geometry: f.geometry,
          properties: {
            ...(f.properties ?? {}),
            nearest_facility: facilityName,
            travel_minutes: minutes === null ? null : Number(minutes.toFixed(2)),
            network_m: reachable ? Math.round(dist[node]) : null,
            mode,
          },
        } as Feature);

        if (reachable && ctx.bool('routes')) {
          const path = graph.pathFrom(node, prev);
          if (path.length > 1) {
            routes.push({
              type: 'Feature',
              geometry: { type: 'LineString', coordinates: path },
              properties: {
                nearest_facility: facilityName,
                travel_minutes: Number((minutes ?? 0).toFixed(2)),
                network_m: Math.round(dist[node]),
              },
            } as Feature);
          }
        }
      }

      times.sort((a, b) => a - b);
      const layers: ToolOutput['layers'] = [{
        name: `Nearest facility — ${ctx.layerName('origins')}`,
        data: fc(points),
        style: { classField: 'travel_minutes', classRamp: 'gyr', radius: 5, weight: 1.2, color: '#ffffff' },
      }];
      if (routes.length) {
        layers.push({
          name: `Routes — ${ctx.layerName('origins')}`,
          data: fc(routes),
          style: { color: '#1d4ed8', weight: 1.2, opacity: 0.6, fillOpacity: 0 },
        });
      }

      return {
        layers,
        stats: [
          ['Origins', String(origins.features.length)],
          ['Unreachable', String(unreachable)],
          ['Median time', times.length ? `${fmt(times[Math.floor(times.length / 2)], 1)} min` : '—'],
          ['Mean time', times.length ? `${fmt(times.reduce((a, b) => a + b, 0) / times.length, 1)} min` : '—'],
          ['Worst time', times.length ? `${fmt(times[times.length - 1], 1)} min` : '—'],
        ],
      };
    },
  },

  {
    id: 'e2sfca',
    name: 'Two-step floating catchment (E2SFCA)',
    group: 'Health accessibility',
    description: 'The standard spatial accessibility index: supply per head of population, with distance decay.',
    params: [
      { key: 'supply', label: 'Facility layer', type: 'layer', kinds: ['point'] },
      { key: 'capacity', label: 'Capacity field', type: 'field', from: 'supply', numeric: true, optional: true,
        hint: 'Beds, doctors, slots. Each facility counts as 1 if left blank.' },
      { key: 'demand', label: 'Population points', type: 'layer', kinds: ['point'] },
      { key: 'population', label: 'Population field', type: 'field', from: 'demand', numeric: true, optional: true,
        hint: 'Each point counts as 1 if left blank.' },
      { key: 'catchment', label: 'Catchment radius (m)', type: 'number', default: 5000, min: 100, step: 500 },
      { key: 'per', label: 'Express score per', type: 'number', default: 1000, min: 1, step: 100,
        hint: 'Scale the index, e.g. beds per 1,000 people.' },
    ],
    run(ctx) {
      const supply = ctx.layer('supply');
      const demand = ctx.layer('demand');
      const d0 = ctx.num('catchment');
      const capField = ctx.field('capacity');
      const popField = ctx.field('population');

      const sPts: Array<{ p: Position; cap: number }> = [];
      for (const f of supply.features) {
        const p = repPoint(f);
        if (!p) continue;
        const cap = capField ? Number((f.properties as Record<string, unknown>)?.[capField]) : 1;
        sPts.push({ p, cap: Number.isFinite(cap) && cap > 0 ? cap : 1 });
      }
      const dPts: Array<{ p: Position; pop: number; f: Feature }> = [];
      for (const f of demand.features) {
        const p = repPoint(f);
        if (!p) continue;
        const pop = popField ? Number((f.properties as Record<string, unknown>)?.[popField]) : 1;
        dPts.push({ p, pop: Number.isFinite(pop) && pop > 0 ? pop : 1, f });
      }
      if (!sPts.length || !dPts.length) throw new Error('Both layers need usable point geometry.');

      // Step 1 — supply-to-demand ratio at each facility.
      ctx.progress('Step 1: supply-to-demand ratios…');
      const ratios: number[] = [];
      for (const s of sPts) {
        let weighted = 0;
        for (const d of dPts) {
          const w = decay(haversine(s.p, d.p), d0);
          if (w > 0) weighted += d.pop * w;
        }
        ratios.push(weighted > 0 ? s.cap / weighted : 0);
      }

      // Step 2 — sum the ratios reachable from each demand point.
      ctx.progress('Step 2: accessibility scores…');
      const scale = ctx.num('per');
      const out: Feature[] = [];
      const scores: number[] = [];
      for (const d of dPts) {
        let score = 0;
        for (let j = 0; j < sPts.length; j++) {
          const w = decay(haversine(d.p, sPts[j].p), d0);
          if (w > 0) score += ratios[j] * w;
        }
        const scaled = score * scale;
        scores.push(scaled);
        out.push({
          type: 'Feature',
          geometry: d.f.geometry,
          properties: {
            ...(d.f.properties ?? {}),
            accessibility: Number(scaled.toFixed(4)),
            catchment_m: d0,
          },
        } as Feature);
      }

      scores.sort((a, b) => a - b);
      const zero = scores.filter((s) => s <= 0).length;
      const totalCap = sPts.reduce((a, b) => a + b.cap, 0);
      const totalPop = dPts.reduce((a, b) => a + b.pop, 0);

      return {
        layers: [{
          name: `Accessibility (E2SFCA) — ${ctx.layerName('demand')}`,
          data: fc(out),
          style: { classField: 'accessibility', classRamp: 'viridis', radius: 5, weight: 1, color: '#ffffff' },
        }],
        stats: [
          ['Facilities', String(sPts.length)],
          ['Total capacity', fmt(totalCap, 0)],
          ['Population points', String(dPts.length)],
          ['Total population', fmt(totalPop, 0)],
          ['Catchment', metresLabel(d0)],
          ['Median score', fmt(scores[Math.floor(scores.length / 2)], 3)],
          ['Zero access', `${zero} (${fmt((zero / scores.length) * 100)}%)`],
          ['City-wide ratio', `${fmt((totalCap / totalPop) * scale, 2)} per ${fmt(scale, 0)}`],
        ],
        message: 'Scores are relative, not absolute — compare them within this study area only.',
      };
    },
  },

  {
    id: 'coverage-gap',
    name: 'Coverage gap',
    group: 'Health accessibility',
    description: 'Grid cells further than a threshold distance from any facility.',
    params: [
      { key: 'facilities', label: 'Facility layer', type: 'layer', kinds: ['point'] },
      { key: 'area', label: 'Study area', type: 'layer', kinds: ['polygon'], optional: true,
        hint: 'Leave blank to use the facilities’ bounding box.' },
      { key: 'threshold', label: 'Threshold (m)', type: 'number', default: 2000, min: 100, step: 100 },
      { key: 'cell', label: 'Cell size (m)', type: 'number', default: 500, min: 100, step: 100 },
    ],
    run(ctx) {
      const res = coverageGap(ctx.layer('facilities'), ctx.maybeLayer('area'), ctx.num('threshold'), ctx.num('cell'));
      return {
        layers: [{
          name: `Coverage gap — ${metresLabel(ctx.num('threshold'))}`,
          data: res.grid,
          style: { classField: 'gap', classRamp: 'heat', fillOpacity: 0.55, weight: 0 },
        }],
        stats: [
          ['Threshold', metresLabel(ctx.num('threshold'))],
          ['Cell size', metresLabel(ctx.num('cell'))],
          ['Cells analysed', res.totalCells.toLocaleString()],
          ['Cells in gap', res.gapCells.toLocaleString()],
          ['Area covered', `${fmt(res.coveredPct)}%`],
          ['Gap area', `${fmt(res.gapAreaKm2)} km²`],
        ],
      };
    },
  },


  /* ---------------- Outbreak & epidemiology ---------------- */

  {
    id: 'select-within',
    name: 'Extract features inside a shape',
    group: 'Outbreak & epidemiology',
    description: 'Pull out everything from a layer that falls inside a polygon you drew or imported.',
    params: [
      { key: 'input', label: 'Layer to extract from', type: 'layer', kinds: ['point'] },
      { key: 'mask', label: 'Selection shape', type: 'layer', kinds: ['polygon'],
        hint: 'A rectangle or polygon from the digitizing toolbar works well.' },
    ],
    run(ctx) {
      const input = ctx.layer('input');
      const out = selectWithin(input, ctx.layer('mask'));
      return {
        layers: [{
          name: `${ctx.layerName('input')} inside ${ctx.layerName('mask')}`,
          data: out,
          style: { color: '#ffffff', fillColor: '#dc2626', weight: 1.6, radius: 6, fillOpacity: 1 },
        }],
        stats: [
          ['Searched', String(input.features.length)],
          ['Inside shape', String(out.features.length)],
          ['Share', `${fmt(input.features.length ? (out.features.length / input.features.length) * 100 : 0)}%`],
        ],
      };
    },
  },

  {
    id: 'case-source',
    name: 'Assign cases to nearest source',
    group: 'Outbreak & epidemiology',
    description: 'John Snow’s method: give every case to its closest candidate source and see which one dominates.',
    params: [
      { key: 'cases', label: 'Case points', type: 'layer', kinds: ['point'] },
      { key: 'sources', label: 'Candidate sources', type: 'layer', kinds: ['point'],
        hint: 'Water points, markets, clinics — whatever you suspect.' },
      { key: 'nameField', label: 'Source name field', type: 'field', from: 'sources', optional: true },
      { key: 'weightField', label: 'Cases per point', type: 'field', from: 'cases', numeric: true, optional: true,
        hint: 'Leave blank if each point is one case.' },
    ],
    run(ctx) {
      const res = assignCasesToSources(
        ctx.layer('cases'), ctx.layer('sources'), ctx.field('nameField'), ctx.field('weightField'));
      return {
        layers: [
          { name: `Cases by source — ${ctx.layerName('cases')}`, data: res.cases,
            style: { classField: 'source_index', classRamp: 'spectral', radius: 4.5, weight: 1, color: '#ffffff' } },
          { name: `Source load — ${ctx.layerName('sources')}`, data: res.sources,
            style: { classField: 'assigned_cases', classRamp: 'heat', radius: 8, weight: 2, color: '#111111', labelField: 'assigned_cases' } },
        ],
        stats: [
          ['Total cases', fmt(res.totalCases, 0)],
          ['Leading source', res.topSourceName],
          ['Its share', `${fmt(res.topSourceShare)}%`],
        ],
        message: res.topSourceShare > 50
          ? `${res.topSourceName} is nearest for ${fmt(res.topSourceShare)}% of cases — a concentration worth investigating.`
          : 'No single source dominates. Cases may have more than one origin, or distance may not be the deciding factor.',
      };
    },
  },

  {
    id: 'thiessen',
    name: 'Thiessen (Voronoi) catchments',
    group: 'Outbreak & epidemiology',
    description: 'The area closer to each source than to any other — the catchment Snow drew by hand.',
    params: [
      { key: 'sources', label: 'Source points', type: 'layer', kinds: ['point'] },
      { key: 'pad', label: 'Extend beyond sources (km)', type: 'number', default: 5, min: 0, step: 1 },
    ],
    run(ctx) {
      const out = thiessen(ctx.layer('sources'), ctx.num('pad'));
      return {
        layers: [{
          name: `Catchments — ${ctx.layerName('sources')}`,
          data: out,
          style: { fillOpacity: 0.18, weight: 1.4 },
        }],
        stats: [['Sources', String(ctx.layer('sources').features.length)], ['Catchments', String(out.features.length)]],
      };
    },
  },

  {
    id: 'scan',
    name: 'Cluster detection (spatial scan)',
    group: 'Outbreak & epidemiology',
    description: 'Kulldorff circular scan: finds the most likely cluster and tests it against chance.',
    params: [
      { key: 'cases', label: 'Case points', type: 'layer', kinds: ['point'] },
      { key: 'population', label: 'Population points', type: 'layer', kinds: ['point'],
        hint: 'The at-risk population, or a control group.' },
      { key: 'popField', label: 'Population field', type: 'field', from: 'population', numeric: true, optional: true },
      { key: 'maxFraction', label: 'Max cluster size (share of population)', type: 'number', default: 0.5, min: 0.05, max: 0.9, step: 0.05 },
      { key: 'sims', label: 'Monte Carlo replications', type: 'number', default: 99, min: 19, max: 999, step: 10,
        hint: 'More replications give a finer p-value and take longer.' },
    ],
    run(ctx) {
      const res = spatialScan(
        ctx.layer('cases'), ctx.layer('population'), ctx.field('popField'),
        ctx.num('maxFraction'), Math.round(ctx.num('sims')), ctx.progress);

      if (!res.cluster) {
        return { stats: [['Result', 'No cluster with excess cases was found.']] };
      }

      const significant = res.pValue <= 0.05;
      return {
        layers: [{
          name: `Most likely cluster (p = ${res.pValue.toFixed(3)})`,
          data: fc([res.cluster]),
          style: { color: significant ? '#dc2626' : '#78716c', fillColor: '#dc2626',
            fillOpacity: significant ? 0.18 : 0.08, weight: 2.4, dashArray: significant ? '' : '6 4' },
        }],
        stats: [
          ['Cluster radius', metresLabel(res.radiusM)],
          ['Cases inside', String(res.casesInside)],
          ['Expected inside', fmt(res.expectedInside, 2)],
          ['Relative risk', fmt(res.relativeRisk, 2)],
          ['Log-likelihood', fmt(res.logLikelihood, 2)],
          ['p-value', res.pValue.toFixed(4)],
          ['Replications', String(res.simulations)],
        ],
        message: significant
          ? `Significant cluster: ${res.casesInside} cases where ${fmt(res.expectedInside, 1)} were expected, ${fmt(res.relativeRisk, 1)}× the background rate (p = ${res.pValue.toFixed(3)}).`
          : `The strongest cluster found is not significant (p = ${res.pValue.toFixed(3)}). Treat it as noise.`,
      };
    },
  },

  {
    id: 'nni',
    name: 'Clustering test (nearest neighbour)',
    group: 'Outbreak & epidemiology',
    description: 'Clark–Evans index: are these points clustered, random, or evenly spread?',
    params: [
      { key: 'points', label: 'Point layer', type: 'layer', kinds: ['point'] },
      { key: 'boundary', label: 'Study area', type: 'layer', kinds: ['polygon'], optional: true,
        hint: 'Leave blank to use the convex hull of the points.' },
    ],
    run(ctx) {
      const res = nearestNeighbourIndex(ctx.layer('points'), ctx.maybeLayer('boundary'));
      return {
        stats: [
          ['Points', String(res.n)],
          ['Study area', `${fmt(res.areaKm2)} km²`],
          ['Mean nearest neighbour', metresLabel(res.observed)],
          ['Expected if random', metresLabel(res.expected)],
          ['Index R', fmt(res.ratio, 3)],
          ['z-score', fmt(res.z, 3)],
          ['p-value', res.p < 0.0001 ? '< 0.0001' : res.p.toFixed(4)],
          ['Verdict', res.verdict],
        ],
        message: `R = ${fmt(res.ratio, 2)}. Below 1 means clustered, 1 means random, above 1 means dispersed.`,
      };
    },
  },

  {
    id: 'exposure',
    name: 'Exposure rings from an origin',
    group: 'Outbreak & epidemiology',
    description: 'Distance bands around a suspected origin, counting what falls in each.',
    params: [
      { key: 'origin', label: 'Origin point', type: 'layer', kinds: ['point'],
        hint: 'Uses the first point in the layer — digitize a single point for this.' },
      { key: 'exposed', label: 'Layer to count', type: 'layer', kinds: ['point'],
        hint: 'Population points, households, facilities.' },
      { key: 'weightField', label: 'Weight field', type: 'field', from: 'exposed', numeric: true, optional: true },
      { key: 'radii', label: 'Ring distances (m)', type: 'text', default: '250, 500, 1000, 2000' },
    ],
    run(ctx) {
      const originLayer = ctx.layer('origin');
      const first = originLayer.features[0];
      const p = first ? repPoint(first) : null;
      if (!p) throw new Error('The origin layer has no usable point.');

      const radii = ctx.str('radii').split(/[,;\s]+/).map(Number).filter((n) => n > 0);
      if (!radii.length) throw new Error('Enter at least one ring distance.');

      const res = exposureRings(p, radii, ctx.layer('exposed'), ctx.field('weightField'));
      const rows: [string, string][] = res.rings.features.map((f) => {
        const q = f.properties as Record<string, unknown>;
        return [String(q.label), `${fmt(Number(q.exposed_in_band), 0)} (${fmt(Number(q.density_per_km2), 1)}/km²)`];
      });

      return {
        layers: [{
          name: `Exposure rings — ${ctx.layerName('exposed')}`,
          data: res.rings,
          style: { classField: 'band_index', classRamp: 'heat', fillOpacity: 0.4, weight: 1.2, labelField: 'label' },
        }],
        stats: [['Total within outermost ring', fmt(res.totalExposed, 0)], ...rows],
      };
    },
  },

  {
    id: 'diffusion',
    name: 'Spread simulation along roads',
    group: 'Outbreak & epidemiology',
    description: 'How far a front travelling along the street network reaches per day from an origin.',
    params: [
      { key: 'origin', label: 'Origin point', type: 'layer', kinds: ['point'] },
      { key: 'roads', label: 'Road layer', type: 'layer', kinds: ['line'] },
      { key: 'rate', label: 'Spread rate (km per day)', type: 'number', default: 1.5, min: 0.05, step: 0.1 },
      { key: 'days', label: 'Days to simulate', type: 'number', default: 5, min: 1, max: 30, step: 1 },
      { key: 'smoothing', label: 'Detail / smoothing (m)', type: 'number', default: 300, min: 40, step: 50 },
    ],
    run(ctx) {
      const originLayer = ctx.layer('origin');
      const first = originLayer.features[0];
      const p = first ? repPoint(first) : null;
      if (!p) throw new Error('The origin layer has no usable point.');

      ctx.progress('Building road graph…');
      const graph = new RoadGraph(ctx.layer('roads'), 'walk');
      if (!graph.size) throw new Error('The road layer produced no routable segments.');

      const node = graph.nearestNode(p, 5000);
      if (node < 0) throw new Error('The origin is not near any road in that layer.');

      const { id: componentId, sizes } = graph.components();
      const originComponent = sizes[componentId[node]] ?? 0;
      const share = originComponent / graph.size;
      if (share < 0.02 && originComponent < 50) {
        throw new Error(
          `The origin sits in an isolated fragment of the network (${originComponent} of ${graph.size} nodes). ` +
          'The road layer is not properly connected there, so a front cannot propagate. ' +
          'Download a complete road network for the area, or move the origin onto the main network.');
      }

      ctx.progress('Propagating…');
      const { dist } = graph.dijkstra([node]);

      const days = Math.round(ctx.num('days'));
      const perDay = ctx.num('rate') * 1000;
      const limits = Array.from({ length: days }, (_, i) => (i + 1) * perDay);

      const bands = networkBands(
        graph, dist, limits, ctx.num('smoothing'), 'len',
        (limit, lower, index, count) => ({
          day: index + 1,
          band_index: count - 1 - index, // day 1 is the hottest
          band_count: count,
          from_m: Math.round(lower),
          to_m: Math.round(limit),
          label: `Day ${index + 1}`,
        }),
      );
      if (!bands.length) throw new Error('Nothing was reached — check that the origin sits on the road network.');

      let reached = 0;
      for (let i = 0; i < dist.length; i++) if (Number.isFinite(dist[i])) reached++;

      return {
        layers: [{
          name: `Spread from origin — ${days} days`,
          data: fc(bands),
          style: { classField: 'band_index', classRamp: 'heat', fillOpacity: 0.5, weight: 0.9, labelField: 'label' },
        }],
        stats: [
          ['Spread rate', `${fmt(ctx.num('rate'), 2)} km/day`],
          ['Days simulated', String(days)],
          ['Furthest reach', metresLabel(limits[limits.length - 1])],
          ['Network nodes', graph.size.toLocaleString()],
          ['Origin component', `${originComponent.toLocaleString()} nodes (${fmt(share * 100)}%)`],
          ['Nodes reached', `${reached.toLocaleString()} (${fmt((reached / graph.size) * 100)}%)`],
        ],
        message: 'A constant-rate front along the network — a geometric model, not an epidemiological one. It says nothing about transmission, immunity or intervention.',
      };
    },
  },

  /* ---------------- Proximity ---------------- */

  {
    id: 'buffer',
    name: 'Buffer',
    group: 'Proximity',
    description: 'Geodesic buffers at one or more distances, optionally dissolved.',
    params: [
      { key: 'input', label: 'Input layer', type: 'layer', kinds: ['point', 'line', 'polygon'] },
      { key: 'radii', label: 'Distances (m)', type: 'text', default: '500, 1000, 2000' },
      { key: 'dissolve', label: 'Dissolve overlaps', type: 'boolean', default: true },
    ],
    run(ctx) {
      const radii = ctx.str('radii').split(/[,;\s]+/).map(Number).filter((n) => n > 0).sort((a, b) => a - b);
      if (!radii.length) throw new Error('Enter at least one distance in metres.');
      const out = multiRingBuffer(ctx.layer('input'), radii, ctx.bool('dissolve'));
      return {
        layers: [{
          name: `Buffer — ${ctx.layerName('input')}`,
          data: out,
          style: { classField: 'radius_m', classRamp: 'blues', fillOpacity: 0.3 },
        }],
        stats: [
          ['Distances', radii.map((r) => metresLabel(r)).join(', ')],
          ['Rings produced', String(out.features.length)],
          ['Total area', `${fmt(areaM2(out) / 1e6)} km²`],
        ],
      };
    },
  },

  {
    id: 'count-within',
    name: 'Count within radius',
    group: 'Proximity',
    description: 'How many features of one layer fall within a radius of each feature of another.',
    params: [
      { key: 'targets', label: 'Target layer', type: 'layer', kinds: ['point', 'polygon'] },
      { key: 'counted', label: 'Layer to count', type: 'layer', kinds: ['point'] },
      { key: 'radius', label: 'Radius (m)', type: 'number', default: 500, min: 10, step: 50 },
    ],
    run(ctx) {
      const a = ctx.layer('targets');
      const res = proximityCount(a, ctx.layer('counted'), ctx.num('radius'));
      return {
        layers: [{
          name: `${ctx.layerName('targets')} — count of ${ctx.layerName('counted')}`,
          data: res.result,
          style: { classField: 'count_within', classRamp: 'spectral', labelField: 'count_within' },
        }],
        stats: [
          ['Radius', metresLabel(ctx.num('radius'))],
          ['Targets with ≥1', `${res.withAny} (${fmt((res.withAny / a.features.length) * 100)}%)`],
          ['Mean per target', fmt(res.mean, 2)],
        ],
      };
    },
  },

  {
    id: 'nearest-join',
    name: 'Join nearest feature',
    group: 'Proximity',
    description: 'Attach the nearest feature of another layer, with its straight-line distance.',
    params: [
      { key: 'input', label: 'Input layer', type: 'layer', kinds: ['point', 'line', 'polygon'] },
      { key: 'join', label: 'Layer to join from', type: 'layer', kinds: ['point'] },
      { key: 'nameField', label: 'Field to copy', type: 'field', from: 'join', optional: true },
    ],
    run(ctx) {
      const input = ctx.layer('input');
      const join = ctx.layer('join');
      const field = ctx.field('nameField');

      const targets: Array<{ p: Position; f: Feature }> = [];
      for (const f of join.features) {
        const p = repPoint(f);
        if (p) targets.push({ p, f });
      }
      if (!targets.length) throw new Error('The join layer has no usable geometry.');

      const out: Feature[] = [];
      const dists: number[] = [];
      for (const f of input.features) {
        const p = repPoint(f);
        if (!p) continue;
        let best = targets[0];
        let bestD = Infinity;
        for (const t of targets) {
          const d = haversine(p, t.p);
          if (d < bestD) { bestD = d; best = t; }
        }
        dists.push(bestD);
        const props = (best.f.properties ?? {}) as Record<string, unknown>;
        out.push({
          type: 'Feature',
          geometry: f.geometry,
          properties: {
            ...(f.properties ?? {}),
            nearest: field ? props[field] ?? null : props.name ?? null,
            nearest_m: Math.round(bestD),
          },
        } as Feature);
      }

      dists.sort((a, b) => a - b);
      return {
        layers: [{
          name: `${ctx.layerName('input')} — nearest ${ctx.layerName('join')}`,
          data: fc(out),
          style: { classField: 'nearest_m', classRamp: 'gyr' },
        }],
        stats: [
          ['Features', String(out.length)],
          ['Median distance', metresLabel(dists[Math.floor(dists.length / 2)] ?? 0)],
          ['Max distance', metresLabel(dists[dists.length - 1] ?? 0)],
        ],
      };
    },
  },

  /* ---------------- Overlay ---------------- */

  {
    id: 'clip',
    name: 'Clip',
    group: 'Overlay',
    description: 'Keep only the parts of a layer that fall inside a polygon mask.',
    params: [
      { key: 'input', label: 'Input layer', type: 'layer', kinds: ['point', 'line', 'polygon'] },
      { key: 'mask', label: 'Clip polygon', type: 'layer', kinds: ['polygon'] },
    ],
    run(ctx) {
      const input = ctx.layer('input');
      const mask = unionAll(polygonsOf(ctx.layer('mask')));
      if (!mask) throw new Error('The clip layer has no polygons.');

      const out: Feature[] = [];
      for (const f of input.features) {
        if (!f.geometry) continue;
        if (f.geometry.type === 'Point') {
          if (turf.booleanPointInPolygon(f.geometry.coordinates as Position, mask as Feature<Polygon>)) out.push(f);
          continue;
        }
        try {
          if (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon') {
            const piece = turf.intersect(turf.featureCollection([f, mask] as never)) as Feature | null;
            if (piece) { piece.properties = f.properties; out.push(piece); }
          } else {
            // Lines: keep those that intersect, which is enough for most use.
            if (turf.booleanIntersects(f, mask)) out.push(f);
          }
        } catch { /* skip features jsts cannot handle */ }
      }

      return {
        layers: [{ name: `${ctx.layerName('input')} clipped`, data: fc(out) }],
        stats: [['Input features', String(input.features.length)], ['Kept', String(out.length)]],
      };
    },
  },

  {
    id: 'intersect',
    name: 'Intersect',
    group: 'Overlay',
    description: 'The overlapping parts of two polygon layers, with attributes from both.',
    params: [
      { key: 'a', label: 'Layer A', type: 'layer', kinds: ['polygon'] },
      { key: 'b', label: 'Layer B', type: 'layer', kinds: ['polygon'] },
    ],
    run(ctx) {
      const A = polygonsOf(ctx.layer('a'));
      const B = polygonsOf(ctx.layer('b'));
      const out: Feature[] = [];
      for (const fa of A) {
        for (const fb of B) {
          try {
            const piece = turf.intersect(turf.featureCollection([fa, fb] as never)) as Feature | null;
            if (!piece) continue;
            piece.properties = { ...(fa.properties ?? {}), ...(fb.properties ?? {}) };
            out.push(piece);
          } catch { /* ignore */ }
        }
      }
      return {
        layers: [{ name: `${ctx.layerName('a')} ∩ ${ctx.layerName('b')}`, data: fc(out), style: { fillOpacity: 0.5 } }],
        stats: [['Pieces', String(out.length)], ['Area', `${fmt(areaM2(fc(out)) / 1e6)} km²`]],
      };
    },
  },

  {
    id: 'difference',
    name: 'Difference',
    group: 'Overlay',
    description: 'Layer A with everything covered by layer B removed.',
    params: [
      { key: 'a', label: 'Layer A (kept)', type: 'layer', kinds: ['polygon'] },
      { key: 'b', label: 'Layer B (removed)', type: 'layer', kinds: ['polygon'] },
    ],
    run(ctx) {
      const B = unionAll(polygonsOf(ctx.layer('b')));
      if (!B) throw new Error('Layer B has no polygons.');
      const out: Feature[] = [];
      for (const fa of polygonsOf(ctx.layer('a'))) {
        try {
          const piece = turf.difference(turf.featureCollection([fa, B] as never)) as Feature | null;
          if (piece) { piece.properties = fa.properties; out.push(piece); }
        } catch { /* ignore */ }
      }
      return {
        layers: [{ name: `${ctx.layerName('a')} − ${ctx.layerName('b')}`, data: fc(out), style: { fillOpacity: 0.5 } }],
        stats: [['Features', String(out.length)], ['Area', `${fmt(areaM2(fc(out)) / 1e6)} km²`]],
      };
    },
  },

  {
    id: 'dissolve',
    name: 'Dissolve',
    group: 'Overlay',
    description: 'Merge polygons into one, or into one per value of a field.',
    params: [
      { key: 'input', label: 'Input layer', type: 'layer', kinds: ['polygon'] },
      { key: 'by', label: 'Group by field', type: 'field', from: 'input', optional: true,
        hint: 'Leave blank to merge everything into a single feature.' },
    ],
    run(ctx) {
      const input = ctx.layer('input');
      const by = ctx.field('by');
      const polys = polygonsOf(input);
      if (!polys.length) throw new Error('No polygons to dissolve.');

      const out: Feature[] = [];
      if (!by) {
        const merged = unionAll(polys);
        if (merged) { merged.properties = { dissolved: polys.length }; out.push(merged); }
      } else {
        const groups = new Map<string, Feature[]>();
        for (const f of polys) {
          const k = String((f.properties as Record<string, unknown>)?.[by] ?? '—');
          const arr = groups.get(k);
          if (arr) arr.push(f); else groups.set(k, [f]);
        }
        for (const [k, members] of groups) {
          const merged = unionAll(members);
          if (merged) { merged.properties = { [by]: k, dissolved: members.length }; out.push(merged); }
        }
      }
      return {
        layers: [{ name: `${ctx.layerName('input')} dissolved`, data: fc(out), style: { fillOpacity: 0.45 } }],
        stats: [['Input polygons', String(polys.length)], ['Output features', String(out.length)]],
      };
    },
  },

  /* ---------------- Geometry ---------------- */

  {
    id: 'centroid',
    name: 'Centroids',
    group: 'Geometry',
    description: 'A point at the centre of each feature, keeping its attributes.',
    params: [{ key: 'input', label: 'Input layer', type: 'layer', kinds: ['line', 'polygon', 'point'] }],
    run(ctx) {
      const out: Feature[] = [];
      for (const f of ctx.layer('input').features) {
        if (!f.geometry) continue;
        try {
          const c = turf.centerOfMass(f as Feature) as Feature;
          c.properties = f.properties;
          out.push(c);
        } catch { /* ignore */ }
      }
      return {
        layers: [{ name: `${ctx.layerName('input')} centroids`, data: fc(out) }],
        stats: [['Points', String(out.length)]],
      };
    },
  },

  {
    id: 'convex-hull',
    name: 'Convex hull',
    group: 'Geometry',
    description: 'The smallest convex polygon containing every feature.',
    params: [{ key: 'input', label: 'Input layer', type: 'layer', kinds: ['point', 'line', 'polygon'] }],
    run(ctx) {
      const hull = turf.convex(ctx.layer('input') as never) as Feature | null;
      if (!hull) throw new Error('Not enough geometry to build a hull.');
      hull.properties = { area_km2: Number((areaM2(hull) / 1e6).toFixed(3)) };
      return {
        layers: [{ name: `${ctx.layerName('input')} hull`, data: fc([hull]), style: { fillOpacity: 0.2 } }],
        stats: [['Area', `${fmt(areaM2(hull) / 1e6)} km²`]],
      };
    },
  },

  {
    id: 'simplify',
    name: 'Simplify',
    group: 'Geometry',
    description: 'Reduce vertex count with a tolerance in metres, for lighter files and cleaner print.',
    params: [
      { key: 'input', label: 'Input layer', type: 'layer', kinds: ['line', 'polygon'] },
      { key: 'tolerance', label: 'Tolerance (m)', type: 'number', default: 50, min: 1, step: 10 },
    ],
    run(ctx) {
      const input = ctx.layer('input');
      // Simplify in projected metres so the tolerance means what it says.
      const proj = projectorFor(input);
      const projected = projectCollection(input, proj.forward);

      let before = 0, after = 0;
      const out: Feature[] = [];
      for (const f of projected.features) {
        if (!f.geometry) continue;
        before += countCoords(f);
        try {
          const simple = turf.simplify(f as Feature, { tolerance: ctx.num('tolerance'), highQuality: true, mutate: false }) as Feature;
          simple.properties = f.properties;
          after += countCoords(simple);
          out.push(simple);
        } catch { out.push(f); after += countCoords(f); }
      }
      const back = projectCollection(fc(out), proj.inverse);

      return {
        layers: [{ name: `${ctx.layerName('input')} simplified`, data: back }],
        stats: [
          ['Projection', proj.label],
          ['Vertices before', before.toLocaleString()],
          ['Vertices after', after.toLocaleString()],
          ['Reduction', `${fmt(before ? ((before - after) / before) * 100 : 0)}%`],
        ],
      };
    },
  },

  {
    id: 'bbox',
    name: 'Bounding box',
    group: 'Geometry',
    description: 'A rectangle covering the full extent of a layer.',
    params: [{ key: 'input', label: 'Input layer', type: 'layer', kinds: ['point', 'line', 'polygon'] }],
    run(ctx) {
      const b = turf.bbox(ctx.layer('input') as never) as [number, number, number, number];
      const poly = turf.bboxPolygon(b) as Feature;
      poly.properties = { west: b[0], south: b[1], east: b[2], north: b[3] };
      return {
        layers: [{ name: `${ctx.layerName('input')} extent`, data: fc([poly]), style: { fillOpacity: 0, weight: 1.6, dashArray: '6 4' } }],
        stats: [
          ['West', b[0].toFixed(5)], ['South', b[1].toFixed(5)],
          ['East', b[2].toFixed(5)], ['North', b[3].toFixed(5)],
          ['Area', `${fmt(areaM2(poly) / 1e6)} km²`],
        ],
      };
    },
  },

  /* ---------------- Density & statistics ---------------- */

  {
    id: 'kde',
    name: 'Kernel density',
    group: 'Density & statistics',
    description: 'A Gaussian density surface over a point layer.',
    params: [
      { key: 'input', label: 'Point layer', type: 'layer', kinds: ['point'] },
      { key: 'bandwidth', label: 'Bandwidth (m)', type: 'number', default: 800, min: 100, step: 100 },
    ],
    run(ctx) {
      const res = kernelDensity(ctx.layer('input'), ctx.num('bandwidth'));
      return {
        layers: [{
          name: `Density — ${ctx.layerName('input')}`,
          data: res.grid,
          style: { classField: 'intensity', classRamp: 'heat', fillOpacity: 0.6, weight: 0 },
        }],
        stats: [
          ['Points', String(ctx.layer('input').features.length)],
          ['Bandwidth', metresLabel(ctx.num('bandwidth'))],
          ['Cells', res.grid.features.length.toLocaleString()],
          ['Peak density', fmt(res.max, 2)],
        ],
      };
    },
  },

  {
    id: 'zonal-count',
    name: 'Count points in polygons',
    group: 'Density & statistics',
    description: 'Points per zone, with area and density per km².',
    params: [
      { key: 'zones', label: 'Zone layer', type: 'layer', kinds: ['polygon'] },
      { key: 'points', label: 'Point layer', type: 'layer', kinds: ['point'] },
    ],
    run(ctx) {
      const res = zonalCount(ctx.layer('zones'), ctx.layer('points'));
      return {
        layers: [{
          name: `${ctx.layerName('zones')} — count of ${ctx.layerName('points')}`,
          data: res.result,
          style: { classField: 'point_count', classRamp: 'viridis', fillOpacity: 0.6, labelField: 'point_count' },
        }],
        stats: [
          ['Zones', String(res.result.features.length)],
          ['Points', String(res.total)],
          ['Outside every zone', String(res.unassigned)],
        ],
      };
    },
  },

  {
    id: 'field-stats',
    name: 'Field statistics',
    group: 'Density & statistics',
    description: 'Summary statistics for a numeric field. Produces no new layer.',
    params: [
      { key: 'input', label: 'Layer', type: 'layer', kinds: ['point', 'line', 'polygon'] },
      { key: 'field', label: 'Numeric field', type: 'field', from: 'input', numeric: true },
    ],
    run(ctx) {
      const field = ctx.field('field');
      if (!field) throw new Error('Choose a numeric field.');
      const v = numbersOf(ctx.layer('input'), field).sort((a, b) => a - b);
      if (!v.length) throw new Error(`No numeric values found in “${field}”.`);

      const sum = v.reduce((a, b) => a + b, 0);
      const mean = sum / v.length;
      const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
      const q = (p: number) => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))];

      return {
        stats: [
          ['Field', field],
          ['Count', String(v.length)],
          ['Sum', fmt(sum, 2)],
          ['Mean', fmt(mean, 3)],
          ['Std dev', fmt(sd, 3)],
          ['Min', fmt(v[0], 3)],
          ['Q1', fmt(q(0.25), 3)],
          ['Median', fmt(q(0.5), 3)],
          ['Q3', fmt(q(0.75), 3)],
          ['Max', fmt(v[v.length - 1], 3)],
        ],
      };
    },
  },
];

function countCoords(f: Feature): number {
  let n = 0;
  const visit = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number') { n++; return; }
    for (const part of c) visit(part);
  };
  if (f.geometry && 'coordinates' in f.geometry) visit((f.geometry as { coordinates: unknown }).coordinates);
  return n;
}

export const TOOL_GROUPS = [...new Set(TOOLS.map((t) => t.group))];
