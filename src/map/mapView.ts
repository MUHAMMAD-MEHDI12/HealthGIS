import L from 'leaflet';
import type { Feature, Geometry } from 'geojson';
import { store } from '../state';
import type { Layer as GisLayer } from '../types';
import { RAMPS, bboxOf, fmt } from '../util';

export interface BasemapDef {
  url: string;
  attr: string;
  sub?: string[];
  maxZoom?: number;
  /** Optional labels/reference tiles drawn over the base. */
  overlay?: string;
}

const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
const ESRI_ATTR = 'Tiles &copy; Esri';

/**
 * Keyless tile providers only. Carto and Stadia/Stamen now require an API key,
 * so they are deliberately not offered here — a basemap that silently fails is
 * worse than one fewer choice.
 */
export const BASEMAPS: Record<string, BasemapDef | null> = {
  // Closest keyless match to the Google Maps base that Earth Engine shows:
  // shaded terrain, green vegetation, muted water, full labels.
  'esri-topo': {
    url: `${ESRI}/World_Topo_Map/MapServer/tile/{z}/{y}/{x}`,
    attr: `${ESRI_ATTR} — Esri, HERE, Garmin, USGS, Intermap, &copy; OpenStreetMap contributors`,
    maxZoom: 19,
  },
  'esri-terrain': {
    url: `${ESRI}/World_Terrain_Base/MapServer/tile/{z}/{y}/{x}`,
    overlay: `${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`,
    attr: `${ESRI_ATTR} — Esri, USGS, NOAA`,
    maxZoom: 13,
  },
  'osm-hot': {
    url: 'https://tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
    attr: '&copy; OpenStreetMap contributors — tiles by Humanitarian OSM Team',
    maxZoom: 19,
  },
  'esri-gray': {
    url: `${ESRI}/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
    overlay: `${ESRI}/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
    attr: `${ESRI_ATTR} — Esri, HERE, Garmin, &copy; OpenStreetMap contributors`,
    maxZoom: 16,
  },
  'esri-street': {
    url: `${ESRI}/World_Street_Map/MapServer/tile/{z}/{y}/{x}`,
    attr: `${ESRI_ATTR} — Esri, HERE, Garmin, &copy; OpenStreetMap contributors`,
    maxZoom: 19,
  },
  'esri-imagery': {
    url: `${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`,
    overlay: `${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`,
    attr: `${ESRI_ATTR} — Esri, Maxar, Earthstar Geographics`,
    maxZoom: 19,
  },
  'esri-dark': {
    url: `${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
    overlay: `${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
    attr: `${ESRI_ATTR} — Esri, HERE, Garmin, &copy; OpenStreetMap contributors`,
    maxZoom: 16,
  },
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attr: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
  },
  opentopo: {
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    sub: ['a', 'b', 'c'],
    attr: 'Map data &copy; OpenStreetMap contributors, SRTM — style &copy; OpenTopoMap (CC-BY-SA)',
    maxZoom: 17,
  },
  none: null,
};

export const DEFAULT_BASEMAP = 'esri-topo';

/** Projects saved before a provider changed fall back rather than go blank. */
export function resolveBasemapKey(key: string | undefined | null): string {
  if (key && key in BASEMAPS) return key;
  return DEFAULT_BASEMAP;
}


/**
 * Colour function for graduated rendering, or null for a flat fill.
 *
 * Exported because the layout's map frames must colour features exactly as the
 * main map does — a printed map whose bands are all one colour while the screen
 * shows four is worse than no map.
 */
export function classifierFor(layer: GisLayer): ((f: Feature) => string) | null {
  const field = layer.style.classField;
  if (!field) return null;
  const ramp = RAMPS[layer.style.classRamp ?? 'teal'] ?? RAMPS.teal;

  // Ordered bands (service areas) index straight into the ramp rather than
  // being binned by quantile, so band 0 is always the first ramp colour.
  const first = layer.data.features[0]?.properties as Record<string, unknown> | undefined;
  if (field === 'band_index' && first && typeof first.band_count === 'number') {
    const n = Math.max(1, Number(first.band_count));
    return (f: Feature) => {
      const i = Number((f.properties as Record<string, unknown>)?.band_index ?? 0);
      const t = n === 1 ? 0 : i / (n - 1);
      return ramp[Math.round(t * (ramp.length - 1))];
    };
  }

  const values: number[] = [];
  for (const f of layer.data.features) {
    const v = Number((f.properties as Record<string, unknown>)?.[field]);
    if (Number.isFinite(v)) values.push(v);
  }
  if (values.length < 2) return null;

  const sorted = [...values].sort((a, b) => a - b);
  const breaks = ramp.map((_, i) => sorted[Math.floor((i / ramp.length) * (sorted.length - 1))]);

  return (f: Feature) => {
    const v = Number((f.properties as Record<string, unknown>)?.[field]);
    if (!Number.isFinite(v)) return '#9ca3af';
    let idx = 0;
    for (let i = ramp.length - 1; i >= 0; i--) {
      if (v >= breaks[i]) { idx = i; break; }
    }
    return ramp[idx];
  };
}

export class MapView {
  map: L.Map;
  private basemapLayer: L.TileLayer | null = null;
  private basemapOverlay: L.TileLayer | null = null;
  private groups = new Map<string, L.LayerGroup>();
  private graticule: L.LayerGroup | null = null;
  private probeMarker: L.LayerGroup | null = null;
  showLabels = true;
  onMapClick: ((latlng: L.LatLng) => void) | null = null;
  /** Return true to swallow the click, e.g. while erasing. */
  onFeatureClick: ((layer: GisLayer, feature: Feature) => boolean) | null = null;

  constructor(container: HTMLElement) {
    this.map = L.map(container, {
      center: [30.3753, 69.3451], // Pakistan
      zoom: 5,
      zoomControl: true,
      preferCanvas: true,
      attributionControl: true,
      // Whole-level steps make the wheel feel like a jump cut. Quarter-level
      // snapping keeps tiles crisp while letting the view ease between scales.
      zoomSnap: 0.25,
      // The +/- control and the keyboard keep whole levels; only the wheel
      // moves in fractions, which is where the jumpiness was felt.
      zoomDelta: 1,
      wheelPxPerZoomLevel: 240,
      wheelDebounceTime: 20,
      zoomAnimation: true,
      fadeAnimation: true,
      markerZoomAnimation: true,
      inertia: true,
      inertiaDeceleration: 2600,
    });
    this.setBasemap(DEFAULT_BASEMAP);

    this.map.on('mousemove', (e: L.LeafletMouseEvent) => {
      const el = document.getElementById('coords');
      if (el) el.textContent = `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
    });
    this.map.on('click', (e: L.LeafletMouseEvent) => this.onMapClick?.(e.latlng));
    this.map.on('zoomend moveend', () => this.updateScalebar());
    this.updateScalebar();
  }

  setBasemap(key: string): void {
    for (const l of [this.basemapLayer, this.basemapOverlay]) if (l) this.map.removeLayer(l);
    this.basemapLayer = null;
    this.basemapOverlay = null;

    const def = BASEMAPS[resolveBasemapKey(key)];
    if (!def) {
      this.map.getContainer().style.background = '#ffffff';
      return;
    }

    this.basemapLayer = L.tileLayer(def.url, {
      pmIgnore: true,
      attribution: def.attr,
      subdomains: def.sub ?? 'abc',
      maxZoom: 19,
      maxNativeZoom: def.maxZoom ?? 19,
      crossOrigin: true,
    }).addTo(this.map);
    this.basemapLayer.setZIndex(0);

    if (def.overlay) {
      this.basemapOverlay = L.tileLayer(def.overlay, {
        subdomains: def.sub ?? 'abc',
        maxZoom: 19,
        maxNativeZoom: def.maxZoom ?? 19,
        crossOrigin: true,
        pane: 'shadowPane',
      }).addTo(this.map);
    }
  }

  setBasemapOpacity(v: number): void {
    this.basemapLayer?.setOpacity(v);
    this.basemapOverlay?.setOpacity(v);
  }

  /** Rebuild every vector layer from the store, bottom-up. */
  render(): void {
    for (const [id, group] of this.groups) {
      if (!store.layers.some((l) => l.id === id)) {
        this.map.removeLayer(group);
        this.groups.delete(id);
      }
    }

    // store.layers[0] draws on top, so add in reverse
    const ordered = [...store.layers].reverse();
    ordered.forEach((layer, i) => {
      let group = this.groups.get(layer.id);
      if (group) { this.map.removeLayer(group); }
      group = this.buildGroup(layer);
      this.groups.set(layer.id, group);
      if (layer.visible) {
        group.addTo(this.map);
        group.eachLayer((child) => {
          if ('setZIndex' in child) (child as unknown as { setZIndex: (z: number) => void }).setZIndex(100 + i);
        });
      }
    });
  }

  private buildGroup(layer: GisLayer): L.LayerGroup {
    const s = layer.style;
    const classed = classifierFor(layer);

    const geo = L.geoJSON(layer.data as never, {
      pmIgnore: true,
      pointToLayer: (feat, latlng) =>
        L.circleMarker(latlng, {
          pmIgnore: true,
          radius: s.radius,
          color: s.color,
          weight: s.weight,
          opacity: s.opacity,
          fillColor: classed ? classed(feat as Feature) : s.fillColor,
          fillOpacity: s.fillOpacity,
        }),
      style: (feat) => {
        const fill = classed && feat ? classed(feat as Feature) : s.fillColor;
        // A classified polygon gets a casing in a darker shade of its own fill,
        // which is what separates nested bands cleanly on a printed map.
        const stroke = classed && layer.kind === 'polygon' ? darken(fill, 0.3) : s.color;
        return {
          color: stroke,
          weight: s.weight,
          opacity: s.opacity,
          dashArray: s.dashArray || undefined,
          fillColor: fill,
          fillOpacity: layer.kind === 'line' ? 0 : s.fillOpacity,
          lineJoin: 'round' as const,
          lineCap: 'round' as const,
        };
      },
      onEachFeature: (feat, lyr) => {
        lyr.on('click', (e: L.LeafletMouseEvent) => {
          if (this.onFeatureClick?.(layer, feat as Feature)) {
            L.DomEvent.stopPropagation(e);
            lyr.closePopup();
          }
        });
        lyr.bindPopup(() => popupHtml(feat as Feature, layer.name), { maxWidth: 320 });
        if (this.showLabels && s.labelField) {
          const v = (feat.properties ?? {})[s.labelField];
          if (v !== undefined && v !== null && String(v).trim() !== '') {
            lyr.bindTooltip(String(v), {
              permanent: true,
              direction: 'right',
              offset: [6, 0],
              className: 'feature-label',
            });
          }
        }
      },
    });

    return L.layerGroup([geo], { pmIgnore: true } as L.LayerOptions);
  }

  zoomTo(layer: GisLayer): void {
    if (!layer.data.features.length) return;
    const [minX, minY, maxX, maxY] = bboxOf(layer.data);
    if (!Number.isFinite(minX)) return;
    this.map.fitBounds([[minY, minX], [maxY, maxX]], { padding: [40, 40], maxZoom: 16 });
  }

  toggleGraticule(on: boolean): void {
    if (this.graticule) { this.map.removeLayer(this.graticule); this.graticule = null; }
    if (!on) return;
    const g = L.layerGroup();
    const b = this.map.getBounds();
    const step = graticuleStep(b.getEast() - b.getWest());
    const style: L.PolylineOptions = { color: '#64748b', weight: 0.6, opacity: 0.7, interactive: false };

    for (let lon = Math.floor(b.getWest() / step) * step; lon <= b.getEast(); lon += step) {
      L.polyline([[b.getSouth(), lon], [b.getNorth(), lon]], style).addTo(g);
      L.marker([b.getSouth(), lon], {
        icon: L.divIcon({ className: 'feature-label', html: lon.toFixed(2) + '°E' }),
        interactive: false,
      }).addTo(g);
    }
    for (let lat = Math.floor(b.getSouth() / step) * step; lat <= b.getNorth(); lat += step) {
      L.polyline([[lat, b.getWest()], [lat, b.getEast()]], style).addTo(g);
      L.marker([lat, b.getWest()], {
        icon: L.divIcon({ className: 'feature-label', html: lat.toFixed(2) + '°N' }),
        interactive: false,
      }).addTo(g);
    }
    this.graticule = g.addTo(this.map);
  }

  showProbe(from: L.LatLngExpression, to: L.LatLngExpression, label: string): void {
    this.clearProbe();
    const g = L.layerGroup();
    L.polyline([from, to], { color: '#f59e0b', weight: 2.5, dashArray: '6 4' }).addTo(g);
    L.circleMarker(from, { radius: 5, color: '#f59e0b', fillColor: '#f59e0b', fillOpacity: 1 }).addTo(g);
    L.circleMarker(to, { radius: 7, color: '#f59e0b', weight: 2.5, fillOpacity: 0 })
      .bindTooltip(label, { permanent: true, direction: 'top', className: 'feature-label' })
      .addTo(g);
    this.probeMarker = g.addTo(this.map);
  }

  clearProbe(): void {
    if (this.probeMarker) { this.map.removeLayer(this.probeMarker); this.probeMarker = null; }
  }

  private updateScalebar(): void {
    const el = document.getElementById('scalebar');
    if (!el) return;
    const centre = this.map.getCenter();
    const p1 = this.map.latLngToContainerPoint(centre);
    const p2 = L.point(p1.x + 100, p1.y);
    const metres = centre.distanceTo(this.map.containerPointToLatLng(p2));
    const nice = niceRound(metres);
    const px = (nice / metres) * 100;
    el.innerHTML = `<div class="bar" style="width:${px.toFixed(0)}px"></div><span>${
      nice >= 1000 ? `${fmt(nice / 1000, 1)} km` : `${fmt(nice, 0)} m`
    }</span>`;
  }
}

function niceRound(m: number): number {
  const pow = 10 ** Math.floor(Math.log10(m));
  const n = m / pow;
  const step = n >= 5 ? 5 : n >= 2 ? 2 : 1;
  return step * pow;
}

function graticuleStep(spanDeg: number): number {
  const candidates = [0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5];
  for (const c of candidates) if (spanDeg / c <= 8) return c;
  return 10;
}

function popupHtml(f: Feature, layerName: string): string {
  const props = (f.properties ?? {}) as Record<string, unknown>;
  const keys = Object.keys(props).slice(0, 14);
  const rows = keys
    .map((k) => `<div class="stat-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(String(props[k] ?? '—'))}</span></div>`)
    .join('');
  return `<b>${escapeHtml(layerName)}</b>${rows || '<div class="note">No attributes</div>'}`;
}

export interface LegendEntry { label: string; color: string; stroke: string }

/**
 * What a legend should say about a layer.
 *
 * A classified layer is several things on one map — four time bands, five
 * density classes — so a legend naming only the layer tells the reader nothing.
 * This returns one entry per class, with the colour actually drawn.
 */
export function legendEntriesFor(layer: GisLayer): LegendEntry[] {
  const s = layer.style;
  const field = s.classField;
  const flat = [{ label: layer.name, color: s.fillColor, stroke: s.color }];
  if (!field) return flat;

  const ramp = RAMPS[s.classRamp ?? 'teal'] ?? RAMPS.teal;
  const first = layer.data.features[0]?.properties as Record<string, unknown> | undefined;

  // Ordered bands carry their own labels — "0–5 min", "Day 3".
  if (field === 'band_index' && first && typeof first.band_count === 'number') {
    const n = Math.max(1, Number(first.band_count));
    const seen = new Map<number, string>();
    for (const f of layer.data.features) {
      const props = (f.properties ?? {}) as Record<string, unknown>;
      const i = Number(props.band_index ?? 0);
      if (!seen.has(i)) seen.set(i, String(props.label ?? `Class ${i + 1}`));
    }
    return [...seen.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([i, label]) => {
        const t = n === 1 ? 0 : i / (n - 1);
        const color = ramp[Math.round(t * (ramp.length - 1))];
        return { label, color, stroke: darken(color, 0.3) };
      });
  }

  // Otherwise quantile breaks, labelled by the range each covers.
  const values: number[] = [];
  for (const f of layer.data.features) {
    const v = Number((f.properties as Record<string, unknown>)?.[field]);
    if (Number.isFinite(v)) values.push(v);
  }
  if (values.length < 2) return flat;

  const sorted = [...values].sort((a, b) => a - b);
  const breaks = ramp.map((_, i) => sorted[Math.floor((i / ramp.length) * (sorted.length - 1))]);
  const max = sorted[sorted.length - 1];

  return ramp.map((color, i) => {
    const lo = breaks[i];
    const hi = i + 1 < ramp.length ? breaks[i + 1] : max;
    const fmtN = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(2).replace(/\.?0+$/, ''));
    return {
      label: i + 1 === ramp.length ? `${fmtN(lo)} +` : `${fmtN(lo)} – ${fmtN(hi)}`,
      color,
      stroke: darken(color, 0.3),
    };
  });
}

/** Mix a hex colour toward black by `amount` (0–1). */
export function darken(hex: string, amount: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const k = 1 - amount;
  const r = Math.round(((n >> 16) & 255) * k);
  const g = Math.round(((n >> 8) & 255) * k);
  const b = Math.round((n & 255) * k);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
