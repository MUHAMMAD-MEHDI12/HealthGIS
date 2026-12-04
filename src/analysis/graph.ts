import type { FeatureCollection, Position } from 'geojson';
import { haversine } from '../util';

/**
 * Routable graph built from a line FeatureCollection.
 *
 * Vertices are snapped to a ~11 m grid so that segments that share an
 * intersection in the source data end up sharing a node. Edge cost is travel
 * time in seconds, derived from the road class where one is present.
 */

export type TravelMode = 'drive' | 'walk';

/** km/h by OSM-style highway class. */
const DRIVE_SPEED: Record<string, number> = {
  motorway: 90, motorway_link: 50,
  trunk: 65, trunk_link: 45,
  primary: 50, primary_link: 40,
  secondary: 40, secondary_link: 35,
  tertiary: 32, tertiary_link: 28,
  unclassified: 28, residential: 22, living_street: 12,
  service: 15, track: 12, road: 25,
};
const WALK_SPEED = 4.8;
const DEFAULT_DRIVE = 30;

const SNAP = 1e4; // 4 decimal places ≈ 11 m

interface Edge { to: number; cost: number; len: number }

export class RoadGraph {
  nodes: Position[] = [];
  adj: Edge[][] = [];
  private index = new Map<string, number>();
  /** uniform grid over node positions, for nearest-node queries */
  private cell = new Map<string, number[]>();
  private cellSize = 0.004; // ≈ 400 m

  constructor(roads: FeatureCollection, mode: TravelMode = 'drive') {
    for (const f of roads.features) {
      const g = f.geometry;
      if (!g) continue;
      const lines: Position[][] =
        g.type === 'LineString' ? [g.coordinates as Position[]]
        : g.type === 'MultiLineString' ? (g.coordinates as Position[][])
        : [];
      if (!lines.length) continue;

      const props = (f.properties ?? {}) as Record<string, unknown>;
      const speed = speedFor(props, mode);

      for (const line of lines) {
        for (let i = 1; i < line.length; i++) {
          const a = this.nodeId(line[i - 1]);
          const b = this.nodeId(line[i]);
          if (a === b) continue;
          const len = haversine(line[i - 1], line[i]);
          const cost = len / (speed / 3.6); // seconds
          this.adj[a].push({ to: b, cost, len });
          // Oneway is honoured when the attribute is present; otherwise
          // both directions are added.
          if (!isOneway(props) || mode === 'walk') {
            this.adj[b].push({ to: a, cost, len });
          }
        }
      }
    }
    this.buildIndex();
  }

  get size(): number { return this.nodes.length; }

  private nodeId(p: Position): number {
    const key = `${Math.round(p[0] * SNAP)},${Math.round(p[1] * SNAP)}`;
    let id = this.index.get(key);
    if (id === undefined) {
      id = this.nodes.length;
      this.nodes.push([p[0], p[1]]);
      this.adj.push([]);
      this.index.set(key, id);
    }
    return id;
  }

  private buildIndex(): void {
    this.cell.clear();
    for (let i = 0; i < this.nodes.length; i++) {
      const k = this.cellKey(this.nodes[i]);
      const arr = this.cell.get(k);
      if (arr) arr.push(i); else this.cell.set(k, [i]);
    }
  }

  private cellKey(p: Position): string {
    return `${Math.floor(p[0] / this.cellSize)},${Math.floor(p[1] / this.cellSize)}`;
  }

  /** Nearest graph node to a position, or -1 beyond maxDist metres. */
  nearestNode(p: Position, maxDist = 1500): number {
    const cx = Math.floor(p[0] / this.cellSize);
    const cy = Math.floor(p[1] / this.cellSize);
    let best = -1;
    let bestD = Infinity;
    for (let ring = 0; ring <= 4; ring++) {
      for (let dx = -ring; dx <= ring; dx++) {
        for (let dy = -ring; dy <= ring; dy++) {
          if (ring > 0 && Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue;
          const arr = this.cell.get(`${cx + dx},${cy + dy}`);
          if (!arr) continue;
          for (const i of arr) {
            const d = haversine(p, this.nodes[i]);
            if (d < bestD) { bestD = d; best = i; }
          }
        }
      }
      if (best >= 0 && bestD <= (ring + 1) * this.cellSize * 111000) break;
    }
    return bestD <= maxDist ? best : -1;
  }

  /**
   * Multi-source Dijkstra. Returns cost (seconds) to every reachable node,
   * plus which source each node was reached from.
   */
  dijkstra(sources: number[], cutoff = Infinity): {
    cost: Float64Array; from: Int32Array; prev: Int32Array; dist: Float64Array;
  } {
    const n = this.nodes.length;
    const cost = new Float64Array(n).fill(Infinity);
    const dist = new Float64Array(n).fill(Infinity);
    const from = new Int32Array(n).fill(-1);
    const prev = new Int32Array(n).fill(-1);
    const heap = new MinHeap();

    for (let s = 0; s < sources.length; s++) {
      const node = sources[s];
      if (node < 0) continue;
      cost[node] = 0;
      dist[node] = 0;
      from[node] = s;
      heap.push(node, 0);
    }

    while (heap.size) {
      const { id, key } = heap.pop()!;
      if (key > cost[id]) continue;
      if (key > cutoff) break;
      for (const e of this.adj[id]) {
        const nc = key + e.cost;
        if (nc < cost[e.to] && nc <= cutoff) {
          cost[e.to] = nc;
          dist[e.to] = dist[id] + e.len;
          from[e.to] = from[id];
          prev[e.to] = id;
          heap.push(e.to, nc);
        }
      }
    }
    return { cost, from, prev, dist };
  }

  /**
   * Connected components of the network. Routing can only ever reach nodes in
   * the same component as its origin, so a caller that lands in an isolated
   * fragment needs to be told rather than handed an empty result.
   */
  components(): { id: Int32Array; sizes: number[] } {
    const id = new Int32Array(this.nodes.length).fill(-1);
    const sizes: number[] = [];
    const stack: number[] = [];

    for (let start = 0; start < this.nodes.length; start++) {
      if (id[start] !== -1) continue;
      const c = sizes.length;
      let size = 0;
      stack.push(start);
      id[start] = c;
      while (stack.length) {
        const node = stack.pop()!;
        size++;
        for (const e of this.adj[node]) {
          if (id[e.to] === -1) { id[e.to] = c; stack.push(e.to); }
        }
      }
      sizes.push(size);
    }
    return { id, sizes };
  }

  /** Walk the shortest-path tree back from a node to its source. */
  pathFrom(node: number, prev: Int32Array): Position[] {
    const out: Position[] = [];
    let cur = node;
    let guard = 0;
    while (cur >= 0 && guard++ < 100000) {
      out.push(this.nodes[cur]);
      cur = prev[cur];
    }
    return out;
  }
}

function speedFor(props: Record<string, unknown>, mode: TravelMode): number {
  if (mode === 'walk') return WALK_SPEED;
  const explicit = Number(props.maxspeed ?? props.speed ?? props.SPEED);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const cls = String(props.highway ?? props.fclass ?? props.type ?? props.CLASS ?? '')
    .toLowerCase().trim();
  return DRIVE_SPEED[cls] ?? DEFAULT_DRIVE;
}

function isOneway(props: Record<string, unknown>): boolean {
  const v = String(props.oneway ?? props.ONEWAY ?? '').toLowerCase();
  return v === 'yes' || v === 'true' || v === '1';
}

/** Binary min-heap keyed on number. */
class MinHeap {
  private ids: number[] = [];
  private keys: number[] = [];

  get size(): number { return this.ids.length; }

  push(id: number, key: number): void {
    this.ids.push(id); this.keys.push(key);
    let i = this.ids.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= this.keys[i]) break;
      this.swap(i, p); i = p;
    }
  }

  pop(): { id: number; key: number } | undefined {
    if (!this.ids.length) return undefined;
    const top = { id: this.ids[0], key: this.keys[0] };
    const lastId = this.ids.pop()!;
    const lastKey = this.keys.pop()!;
    if (this.ids.length) {
      this.ids[0] = lastId; this.keys[0] = lastKey;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < this.keys.length && this.keys[l] < this.keys[m]) m = l;
        if (r < this.keys.length && this.keys[r] < this.keys[m]) m = r;
        if (m === i) break;
        this.swap(i, m); i = m;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    [this.ids[a], this.ids[b]] = [this.ids[b], this.ids[a]];
    [this.keys[a], this.keys[b]] = [this.keys[b], this.keys[a]];
  }
}
