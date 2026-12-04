import L from 'leaflet';
import '@geoman-io/leaflet-geoman-free';
import '@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.css';
import type { Feature, FeatureCollection } from 'geojson';
import { store } from '../state';
import { fc, toast, uid } from '../util';

/**
 * On-map digitizing.
 *
 * Drawn features go into an ordinary editable layer that behaves like any
 * other: it can be styled, analysed and exported. Each shape carries its own
 * measured length or area so the numbers are there without a second step.
 */

export type DrawShape = 'Marker' | 'Line' | 'Polygon' | 'Rectangle' | 'Circle';

export class Digitizer {
  private map: L.Map;
  private group: L.FeatureGroup;
  /** Store layer that drawn shapes are written into. */
  private targetLayerId: string | null = null;
  /**
   * Label applied to each new shape, numbered as it goes.
   *
   * Hand-mapping is the normal case wherever OpenStreetMap has no coverage,
   * and an unnamed point cannot be labelled on a map or joined to anything, so
   * naming has to happen at the moment of drawing rather than afterwards.
   */
  labelProvider: (() => string) | null = null;
  private labelCounts = new Map<string, number>();
  private onChange: () => void;

  constructor(map: L.Map, onChange: () => void) {
    this.map = map;
    this.onChange = onChange;
    this.group = L.featureGroup().addTo(map);

    map.pm.setGlobalOptions({
      snappable: true,
      snapDistance: 18,
      allowSelfIntersection: false,
      layerGroup: this.group,
      templineStyle: { color: '#14b8a6', weight: 2 },
      hintlineStyle: { color: '#14b8a6', weight: 2, dashArray: '5 5' },
      pathOptions: { color: '#14b8a6', fillColor: '#14b8a6', fillOpacity: 0.25, weight: 2 },
    });

    map.on('pm:create', (e: { layer: L.Layer; shape: string }) => {
      this.commit(e.layer, e.shape);
      this.group.removeLayer(e.layer);
    });
  }

  /** The store layer new shapes are appended to, created on first use. */
  private target(): { id: string; data: FeatureCollection } {
    let layer = store.layer(this.targetLayerId);
    if (!layer) {
      const created = store.addLayer('Digitized features', fc([]), 'digitize', {
        style: { color: '#0f766e', fillColor: '#14b8a6', fillOpacity: 0.3, weight: 2, radius: 6 } as never,
      });
      this.targetLayerId = created.id;
      layer = created;
    }
    return { id: layer.id, data: layer.data };
  }

  /** Point an existing layer at the digitizer, so edits append to it. */
  setTarget(id: string | null): void {
    this.targetLayerId = id;
  }

  getTargetId(): string | null {
    return this.targetLayerId;
  }

  start(shape: DrawShape): void {
    this.map.pm.enableDraw(shape === 'Line' ? 'Line' : shape, { continueDrawing: true });
  }

  stop(): void {
    // Geoman walks every layer when leaving a mode; a stray layer it does not
    // own should not take the app down with it.
    try { this.map.pm.disableDraw(); } catch { /* not drawing */ }
    try { this.map.pm.disableGlobalEditMode(); } catch { /* not editing */ }
    try { this.map.pm.disableGlobalRemovalMode(); } catch { /* not removing */ }
    try { this.map.pm.disableGlobalDragMode(); } catch { /* not dragging */ }
  }

  toggleEdit(on: boolean): void {
    try {
      if (on) this.map.pm.enableGlobalEditMode();
      else this.map.pm.disableGlobalEditMode();
    } catch {
      toast('Nothing drawn to edit yet.', 'warn');
    }
  }

  /** Convert a drawn Leaflet layer into a store feature with measurements. */
  private commit(layer: L.Layer, shape: string): void {
    const target = this.target();
    let feature: Feature | null = null;

    if (shape === 'Circle' && layer instanceof L.Circle) {
      // A circle has no GeoJSON equivalent, so store it as a buffered polygon.
      const centre = layer.getLatLng();
      const radius = layer.getRadius();
      const ring: [number, number][] = [];
      for (let i = 0; i <= 64; i++) {
        const a = (i / 64) * 2 * Math.PI;
        const dLat = (radius * Math.cos(a)) / 111320;
        const dLon = (radius * Math.sin(a)) / (111320 * Math.cos((centre.lat * Math.PI) / 180));
        ring.push([centre.lng + dLon, centre.lat + dLat]);
      }
      feature = {
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [ring] },
        properties: { shape: 'circle', radius_m: Math.round(radius) },
      } as Feature;
    } else {
      const geo = (layer as unknown as { toGeoJSON: () => Feature }).toGeoJSON();
      feature = { ...geo, properties: { ...(geo.properties ?? {}) } };
    }

    if (!feature?.geometry) return;

    const label = (this.labelProvider?.() ?? '').trim();
    const named: Record<string, unknown> = {};
    if (label) {
      const n = (this.labelCounts.get(label) ?? 0) + 1;
      this.labelCounts.set(label, n);
      named.name = `${label} ${n}`;
      named.category = label;
    }

    feature.properties = {
      id: uid('f'),
      shape: shape.toLowerCase(),
      ...named,
      ...(feature.properties ?? {}),
    };
    attachMeasurements(feature);

    target.data.features.push(feature);
    store.refreshKind(target.id);
    store.selectedLayerId = target.id;
    store.emit();
    this.onChange();

    const shown = String(feature.properties?.name ?? feature.geometry.type);
    toast(`${shown} added to “${store.layer(target.id)?.name}”.`);
  }
}

/** Length in metres for lines, geodesic area for polygons. */
function attachMeasurements(f: Feature): void {
  const props = f.properties as Record<string, unknown>;
  const g = f.geometry;
  if (!g) return;

  if (g.type === 'LineString' || g.type === 'MultiLineString') {
    const lines = g.type === 'LineString' ? [g.coordinates] : g.coordinates;
    let total = 0;
    for (const line of lines as number[][][]) {
      for (let i = 1; i < line.length; i++) total += metres(line[i - 1], line[i]);
    }
    props.length_m = Math.round(total);
    props.length_km = Number((total / 1000).toFixed(3));
  }

  if (g.type === 'Polygon' || g.type === 'MultiPolygon') {
    const area = sphericalArea(g.type === 'Polygon' ? [g.coordinates] : g.coordinates as number[][][][]);
    props.area_m2 = Math.round(area);
    props.area_km2 = Number((area / 1e6).toFixed(4));
    props.area_ha = Number((area / 1e4).toFixed(3));
  }
}

function metres(a: number[], b: number[]): number {
  const R = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toRad;
  const dLon = (b[0] - a[0]) * toRad;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a[1] * toRad) * Math.cos(b[1] * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Geodesic polygon area on the sphere, in m². */
function sphericalArea(polys: number[][][][]): number {
  const R = 6371008.8;
  let total = 0;
  for (const poly of polys) {
    poly.forEach((ring, i) => {
      const a = Math.abs(ringArea(ring, R));
      total += i === 0 ? a : -a; // holes subtract
    });
  }
  return Math.abs(total);
}

function ringArea(ring: number[][], R: number): number {
  if (ring.length < 3) return 0;
  const toRad = Math.PI / 180;
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const p1 = ring[i];
    const p2 = ring[(i + 1) % ring.length];
    sum += (p2[0] - p1[0]) * toRad * (2 + Math.sin(p1[1] * toRad) + Math.sin(p2[1] * toRad));
  }
  return (sum * R * R) / 2;
}
