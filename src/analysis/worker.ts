/// <reference lib="webworker" />
import type { FeatureCollection, Position } from 'geojson';
import { RoadGraph, type TravelMode } from './graph';
import { networkBands, serviceArea } from './tools';
import { fc, repPoint } from '../util';

/**
 * Heavy network analysis, off the main thread.
 *
 * Building a graph from a real OSM road layer and buffering the reachable
 * sub-network takes seconds to minutes. Run on the main thread that freezes the
 * whole tab, including the spinner that is supposed to say it is working.
 */

type Request =
  | { id: number; kind: 'serviceArea'; facilities: FeatureCollection; roads: FeatureCollection;
      breaks: number[]; mode: TravelMode; smoothing: number; exact: boolean }
  | { id: number; kind: 'diffusion'; origin: Position; roads: FeatureCollection;
      perDay: number; days: number; smoothing: number }
  | { id: number; kind: 'networkNearest'; origins: FeatureCollection; facilities: FeatureCollection;
      roads: FeatureCollection; mode: TravelMode; nameField: string | null; routes: boolean };

export type WorkerResponse =
  | { id: number; type: 'progress'; message: string }
  | { id: number; type: 'done'; payload: unknown }
  | { id: number; type: 'error'; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

const post = (msg: WorkerResponse) => ctx.postMessage(msg);

ctx.onmessage = (event: MessageEvent<Request>) => {
  const req = event.data;
  const progress = (message: string) => post({ id: req.id, type: 'progress', message });

  try {
    switch (req.kind) {
      case 'serviceArea': {
        progress('Building road graph…');
        const res = serviceArea(req.facilities, req.roads, req.breaks, req.mode, req.smoothing, progress, req.exact);
        post({ id: req.id, type: 'done', payload: res });
        return;
      }

      case 'diffusion': {
        progress('Building road graph…');
        const graph = new RoadGraph(req.roads, 'walk');
        if (!graph.size) throw new Error('The road layer produced no routable segments.');

        const node = graph.nearestNode(req.origin, 5000);
        if (node < 0) throw new Error('The origin is not near any road in that layer.');

        const { id: componentId, sizes } = graph.components();
        const originComponent = sizes[componentId[node]] ?? 0;
        const share = originComponent / graph.size;
        if (share < 0.02 && originComponent < 50) {
          throw new Error(
            `The origin sits in an isolated fragment of the network (${originComponent} of ${graph.size} nodes). ` +
            'The road layer is not properly connected there, so a front cannot propagate.');
        }

        progress('Propagating…');
        const { dist } = graph.dijkstra([node]);
        const limits = Array.from({ length: req.days }, (_, i) => (i + 1) * req.perDay);

        const bands = networkBands(graph, dist, limits, req.smoothing, 'len',
          (limit, lower, index, count) => ({
            day: index + 1,
            band_index: count - 1 - index,
            band_count: count,
            from_m: Math.round(lower),
            to_m: Math.round(limit),
            label: `Day ${index + 1}`,
          }), progress);

        let reached = 0;
        for (let i = 0; i < dist.length; i++) if (Number.isFinite(dist[i])) reached++;

        post({ id: req.id, type: 'done',
          payload: { bands: fc(bands), reached, size: graph.size, originComponent, share } });
        return;
      }

      case 'networkNearest': {
        progress('Building road graph…');
        const graph = new RoadGraph(req.roads, req.mode);
        if (!graph.size) throw new Error('The road layer produced no routable segments.');

        const sourceNodes: number[] = [];
        const sourceNames: string[] = [];
        req.facilities.features.forEach((f, i) => {
          const p = repPoint(f);
          if (!p) return;
          const n = graph.nearestNode(p);
          if (n < 0) return;
          sourceNodes.push(n);
          const props = (f.properties ?? {}) as Record<string, unknown>;
          sourceNames.push(String((req.nameField && props[req.nameField]) ?? props.name ?? `Facility ${i + 1}`));
        });
        if (!sourceNodes.length) throw new Error('No facility could be snapped to the road network.');

        progress('Routing…');
        const { cost, from, prev, dist } = graph.dijkstra(sourceNodes);

        const points: unknown[] = [];
        const routes: unknown[] = [];
        let unreachable = 0;
        const times: number[] = [];

        for (const f of req.origins.features) {
          const p = repPoint(f);
          if (!p) continue;
          const node = graph.nearestNode(p, 3000);
          const reachable = node >= 0 && Number.isFinite(cost[node]);
          if (!reachable) unreachable++;

          const sourceIdx = reachable ? from[node] : -1;
          const name = sourceIdx >= 0 ? sourceNames[sourceIdx] : null;
          const minutes = reachable ? cost[node] / 60 : null;
          if (minutes !== null) times.push(minutes);

          points.push({
            type: 'Feature',
            geometry: f.geometry,
            properties: {
              ...(f.properties ?? {}),
              nearest_facility: name,
              travel_minutes: minutes === null ? null : Number(minutes.toFixed(2)),
              network_m: reachable ? Math.round(dist[node]) : null,
              mode: req.mode,
            },
          });

          if (reachable && req.routes) {
            const path = graph.pathFrom(node, prev);
            if (path.length > 1) {
              routes.push({
                type: 'Feature',
                geometry: { type: 'LineString', coordinates: path },
                properties: {
                  nearest_facility: name,
                  travel_minutes: Number((minutes ?? 0).toFixed(2)),
                  network_m: Math.round(dist[node]),
                },
              });
            }
          }
        }

        times.sort((a, b) => a - b);
        post({ id: req.id, type: 'done',
          payload: { points, routes, unreachable, times } });
        return;
      }
    }
  } catch (err) {
    post({ id: req.id, type: 'error', message: (err as Error).message });
  }
};
