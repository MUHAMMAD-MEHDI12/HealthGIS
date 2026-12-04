import type { Feature, FeatureCollection, Geometry, Position } from 'geojson';
import type { GeomKind, LayerStyle } from './types';

export const uid = (p = 'id') => `${p}_${Math.random().toString(36).slice(2, 9)}`;

/** Palette used when a new layer needs a colour. */
const PALETTE = [
  '#e11d48', '#0ea5e9', '#f59e0b', '#8b5cf6', '#10b981',
  '#ec4899', '#3b82f6', '#f97316', '#14b8a6', '#a855f7',
];
let paletteCursor = 0;
export const nextColor = () => PALETTE[paletteCursor++ % PALETTE.length];

export const RAMPS: Record<string, string[]> = {
  /** Ordered accessibility ramp: nearest = green, furthest = red. */
  gyr: ['#4d8c2f', '#8cba54', '#d6e08a', '#f7dd87', '#f0a860', '#e2685f'],
  teal: ['#ccfbf1', '#5eead4', '#14b8a6', '#0f766e', '#134e4a'],
  viridis: ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'],
  heat: ['#fee5d9', '#fcae91', '#fb6a4a', '#de2d26', '#a50f15'],
  blues: ['#eff6ff', '#bfdbfe', '#60a5fa', '#2563eb', '#1e3a8a'],
  spectral: ['#2b83ba', '#abdda4', '#ffffbf', '#fdae61', '#d7191c'],
};

export function defaultStyle(kind: GeomKind): LayerStyle {
  const c = nextColor();
  return {
    color: c,
    fillColor: c,
    fillOpacity: kind === 'polygon' ? 0.35 : 0.85,
    weight: kind === 'line' ? 2.5 : 1.5,
    radius: 5,
    opacity: 1,
    dashArray: '',
    labelField: null,
    classField: null,
    classRamp: 'teal',
  };
}

export function detectKind(fc: FeatureCollection): GeomKind {
  const kinds = new Set<string>();
  for (const f of fc.features) {
    const t = f.geometry?.type;
    if (!t) continue;
    if (t === 'Point' || t === 'MultiPoint') kinds.add('point');
    else if (t === 'LineString' || t === 'MultiLineString') kinds.add('line');
    else if (t === 'Polygon' || t === 'MultiPolygon') kinds.add('polygon');
  }
  if (kinds.size === 1) return [...kinds][0] as GeomKind;
  return kinds.size === 0 ? 'point' : 'mixed';
}

/** Field names present across the collection, in first-seen order. */
export function fieldsOf(fc: FeatureCollection): string[] {
  const seen: string[] = [];
  for (const f of fc.features.slice(0, 500)) {
    for (const k of Object.keys(f.properties ?? {})) {
      if (!seen.includes(k)) seen.push(k);
    }
  }
  return seen;
}

export function numericFieldsOf(fc: FeatureCollection): string[] {
  return fieldsOf(fc).filter((k) =>
    fc.features.some((f) => typeof (f.properties as Record<string, unknown>)?.[k] === 'number'),
  );
}

/** Great-circle distance in metres. */
export function haversine(a: Position, b: Position): number {
  const R = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toRad;
  const dLon = (b[0] - a[0]) * toRad;
  const la1 = a[1] * toRad;
  const la2 = b[1] * toRad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function bboxOf(fc: FeatureCollection): [number, number, number, number] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const visit = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number' && typeof c[1] === 'number') {
      const [x, y] = c as number[];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      return;
    }
    for (const part of c) visit(part);
  };
  for (const f of fc.features) if (f.geometry && 'coordinates' in f.geometry) visit((f.geometry as { coordinates: unknown }).coordinates);
  return [minX, minY, maxX, maxY];
}

/** Every vertex of a geometry, flattened. */
export function coordsOf(g: Geometry): Position[] {
  const out: Position[] = [];
  const visit = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number') { out.push(c as Position); return; }
    for (const p of c) visit(p);
  };
  if ('coordinates' in g) visit((g as { coordinates: unknown }).coordinates);
  return out;
}

/** Representative point of any geometry (centroid of vertices). */
export function repPoint(f: Feature): Position | null {
  if (!f.geometry) return null;
  const cs = coordsOf(f.geometry);
  if (!cs.length) return null;
  if (f.geometry.type === 'Point') return cs[0];
  let x = 0, y = 0;
  for (const c of cs) { x += c[0]; y += c[1]; }
  return [x / cs.length, y / cs.length];
}

export const fc = (features: Feature[]): FeatureCollection =>
  ({ type: 'FeatureCollection', features } as FeatureCollection);

export function parseNumberList(s: string): number[] {
  return s
    .split(/[,;\s]+/)
    .map((v) => Number(v.trim()))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
}

export function fmt(n: number, digits = 1): string {
  if (!Number.isFinite(n)) return '—';
  if (Math.abs(n) >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  return n.toFixed(digits).replace(/\.0+$/, '');
}

export function metresLabel(m: number): string {
  return m >= 1000 ? `${fmt(m / 1000, 2)} km` : `${fmt(m, 0)} m`;
}

export function downloadBlob(content: BlobPart, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function toast(message: string, kind: 'ok' | 'error' | 'warn' = 'ok', ms = 3600): void {
  const host = document.getElementById('toast-host');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast ${kind === 'ok' ? '' : kind}`.trim();
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

let busyDepth = 0;

/**
 * Show or hide the working overlay. Calls nest, so every busy(true) needs its
 * own busy(false). Hiding never rewrites the caption — otherwise an unwinding
 * call would replace a still-relevant message with a generic one.
 */
export function busy(on: boolean, text?: string): void {
  busyDepth = Math.max(0, busyDepth + (on ? 1 : -1));
  const box = document.getElementById('busy');
  const label = document.getElementById('busy-text');
  if (on && label) label.textContent = text ?? 'Working…';
  box?.classList.toggle('hidden', busyDepth === 0);
  if (busyDepth === 0) { clearTimeout(escapeTimer); box?.classList.remove('dismissible'); }
  else armEscape();
}

/** Force the overlay down, whatever the counter says. */
export function busyReset(): void {
  busyDepth = 0;
  clearTimeout(escapeTimer);
  const box = document.getElementById('busy');
  box?.classList.add('hidden');
  box?.classList.remove('dismissible');
}

/**
 * After a while, let the overlay be clicked away. A long analysis is normal,
 * but an overlay that cannot be dismissed turns any mistake into a dead end.
 */
let escapeTimer: ReturnType<typeof setTimeout> | undefined;
let escapeBound = false;

function armEscape(): void {
  clearTimeout(escapeTimer);
  escapeTimer = setTimeout(() => {
    const box = document.getElementById('busy');
    if (!box || box.classList.contains('hidden')) return;
    box.classList.add('dismissible');
    if (!escapeBound) {
      escapeBound = true;
      box.addEventListener('click', () => {
        if (box.classList.contains('dismissible')) {
          busyReset();
          toast('Dismissed. Any work still running will finish in the background.', 'warn');
        }
      });
    }
  }, 20000);
}

/**
 * Update the overlay's caption without touching the counter. Progress
 * reporting must not look like another request to show the overlay, or the
 * counter never returns to zero and the spinner stays up for good.
 */
export function busyMessage(text: string): void {
  const label = document.getElementById('busy-text');
  if (label && busyDepth > 0) label.textContent = text;
}

/** Let the browser paint before a long synchronous task. */
export const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
