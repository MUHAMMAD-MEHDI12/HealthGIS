import osmtogeojson from 'osmtogeojson';
import type { Feature, FeatureCollection } from 'geojson';

/**
 * Live data from OpenStreetMap, fetched in the browser.
 *
 * Nominatim resolves a place name to a bounding box; Overpass returns the
 * features inside it. Both are public endpoints with usage policies — the
 * requests here are deliberately one-at-a-time and bounded by area.
 */

const NOMINATIM = 'https://nominatim.openstreetmap.org';
/**
 * Public Overpass mirrors. All are community-run and rate-limit by address, so
 * the list is rotated rather than walked from the top every time — otherwise
 * the first entry absorbs every request and starts refusing within minutes.
 */
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.osm.ch/api/interpreter',
  'https://overpass.osm.jp/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

let rotation = Math.floor(Math.random() * OVERPASS_ENDPOINTS.length);

function mirrorOrder(): string[] {
  const start = rotation++ % OVERPASS_ENDPOINTS.length;
  return [...OVERPASS_ENDPOINTS.slice(start), ...OVERPASS_ENDPOINTS.slice(0, start)];
}

export interface PlaceResult {
  name: string;
  lat: number;
  lon: number;
  /** south, west, north, east */
  bbox: [number, number, number, number];
  type: string;
}

export async function searchPlace(query: string, limit = 6): Promise<PlaceResult[]> {
  const url = `${NOMINATIM}/search?format=jsonv2&limit=${limit}&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Place search failed (HTTP ${res.status}).`);
  const rows = (await res.json()) as Array<{
    display_name: string; lat: string; lon: string; boundingbox: string[]; type: string;
  }>;
  return rows.map((r) => ({
    name: r.display_name,
    lat: Number(r.lat),
    lon: Number(r.lon),
    bbox: [Number(r.boundingbox[0]), Number(r.boundingbox[2]), Number(r.boundingbox[1]), Number(r.boundingbox[3])],
    type: r.type,
  }));
}

/* ------------------------------------------------------------------ */
/* Overpass feature presets                                            */
/* ------------------------------------------------------------------ */

export interface OsmPreset {
  id: string;
  label: string;
  /** Overpass statements, each already scoped with {{bbox}} */
  query: (bbox: string) => string;
  /** Point presets collapse ways and relations to their centroid. */
  centroid: boolean;
  hint: string;
}

export const OSM_PRESETS: OsmPreset[] = [
  {
    id: 'hospitals',
    label: 'Hospitals',
    centroid: true,
    hint: 'amenity=hospital',
    query: (b) => `nwr["amenity"="hospital"](${b});`,
  },
  {
    id: 'clinics',
    label: 'Clinics & doctors',
    centroid: true,
    hint: 'amenity=clinic / doctors',
    query: (b) => `nwr["amenity"~"^(clinic|doctors)$"](${b});`,
  },
  {
    id: 'pharmacies',
    label: 'Pharmacies',
    centroid: true,
    hint: 'amenity=pharmacy',
    query: (b) => `nwr["amenity"="pharmacy"](${b});`,
  },
  {
    id: 'schools',
    label: 'Schools',
    centroid: true,
    hint: 'amenity=school / college / university',
    query: (b) => `nwr["amenity"~"^(school|college|university)$"](${b});`,
  },
  {
    id: 'fastfood',
    label: 'Fast food',
    centroid: true,
    hint: 'amenity=fast_food',
    query: (b) => `nwr["amenity"="fast_food"](${b});`,
  },
  {
    id: 'restaurants',
    label: 'Restaurants & cafes',
    centroid: true,
    hint: 'amenity=restaurant / cafe',
    query: (b) => `nwr["amenity"~"^(restaurant|cafe)$"](${b});`,
  },
  {
    id: 'roads_drive',
    label: 'Road network (driving)',
    centroid: false,
    hint: 'highway=motorway…residential',
    query: (b) =>
      `way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"](${b});`,
  },
  {
    id: 'roads_walk',
    label: 'Walkable paths',
    centroid: false,
    hint: 'highway incl. footway, path',
    query: (b) =>
      `way["highway"~"^(footway|path|pedestrian|steps|living_street|residential|service|track|unclassified|tertiary|secondary|primary)$"](${b});`,
  },
  {
    id: 'buildings',
    label: 'Buildings',
    centroid: false,
    hint: 'building=*',
    query: (b) => `way["building"](${b});`,
  },
  {
    id: 'landuse_residential',
    label: 'Residential areas',
    centroid: false,
    hint: 'landuse=residential',
    query: (b) => `nwr["landuse"="residential"](${b});`,
  },
  {
    id: 'admin',
    label: 'Administrative boundaries',
    centroid: false,
    hint: 'boundary=administrative',
    query: (b) => `relation["boundary"="administrative"]["admin_level"~"^(4|5|6|7|8|9)$"](${b});`,
  },
  {
    id: 'water',
    label: 'Rivers & water',
    centroid: false,
    hint: 'natural=water / waterway',
    query: (b) => `nwr["natural"="water"](${b});way["waterway"~"^(river|canal)$"](${b});`,
  },
];

/* ------------------------------------------------------------------ */
/* Fetching                                                            */
/* ------------------------------------------------------------------ */

export interface BBox { south: number; west: number; north: number; east: number }

/** Rough area of a bounding box in km², used to refuse hopeless downloads. */
export function bboxAreaKm2(b: BBox): number {
  const midLat = ((b.north + b.south) / 2) * (Math.PI / 180);
  const h = (b.north - b.south) * 111.32;
  const w = (b.east - b.west) * 111.32 * Math.cos(midLat);
  return Math.abs(h * w);
}

export interface FetchOptions {
  onProgress?: (message: string) => void;
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** When the last request went out, so consecutive downloads do not hammer a mirror. */
let lastRequestAt = 0;
const MIN_GAP_MS = 1200;

export async function fetchOsm(
  preset: OsmPreset,
  bbox: BBox,
  opts: FetchOptions = {},
): Promise<FeatureCollection> {
  const b = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
  const timeout = Math.round((opts.timeoutMs ?? 90000) / 1000);
  const ql = `[out:json][timeout:${timeout}];(${preset.query(b)});out ${preset.centroid ? 'center' : 'geom'};`;

  let lastError: Error | null = null;

  for (const endpoint of mirrorOrder()) {
    const host = new URL(endpoint).hostname;

    // Two attempts per mirror: a rate limit usually clears within seconds.
    for (let attempt = 0; attempt < 2; attempt++) {
      const since = Date.now() - lastRequestAt;
      if (since < MIN_GAP_MS) await sleep(MIN_GAP_MS - since);

      try {
        opts.onProgress?.(attempt ? `Retrying ${host}…` : `Querying ${host}…`);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 90000);
        lastRequestAt = Date.now();

        const res = await fetch(endpoint, {
          method: 'POST',
          body: new URLSearchParams({ data: ql }),
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (res.status === 429 || res.status === 504 || res.status === 503) {
          lastError = new Error(`${host} is busy (HTTP ${res.status}).`);
          if (attempt === 0) { await sleep(2500); continue; }
          break;
        }
        if (!res.ok) {
          lastError = new Error(`${host} returned HTTP ${res.status}.`);
          break;
        }

        // Overpass answers an error with an XML document and a 200 status, so
        // the body has to be inspected rather than trusted.
        const text = await res.text();
        const trimmed = text.trimStart();
        if (!trimmed.startsWith('{')) {
          const reason = remarkOf(trimmed);
          lastError = new Error(`${host}: ${reason}`);
          if (attempt === 0 && /rate.?limit|too many|slot/i.test(reason)) { await sleep(3000); continue; }
          break;
        }

        const json = JSON.parse(text) as { remark?: string };
        if (json.remark && /error|exceeded|timed out/i.test(json.remark)) {
          lastError = new Error(`${host}: ${json.remark}`);
          break;
        }

        const geo = osmtogeojson(json) as FeatureCollection;
        return preset.centroid ? toPoints(geo) : geo;
      } catch (err) {
        const e = err as Error;
        lastError = e.name === 'AbortError'
          ? new Error('The query timed out — try a smaller area.')
          : e;
        break;
      }
    }
  }

  throw new Error(
    `${lastError?.message ?? 'Every Overpass mirror refused the request.'} ` +
    'Public Overpass mirrors limit how often one address may query them — wait a minute and try again, or download one layer at a time.',
  );
}

/** Pull the human-readable reason out of an Overpass XML error document. */
function remarkOf(xml: string): string {
  const remark = /<remark>\s*([\s\S]*?)\s*<\/remark>/i.exec(xml);
  if (remark) return remark[1].replace(/\s+/g, ' ').slice(0, 200);
  if (/rate_limited|Rate limit/i.test(xml)) return 'rate limited — too many requests from this address.';
  if (/<html/i.test(xml)) return 'returned a web page instead of data (the mirror may be down).';
  return 'returned an error document instead of data.';
}

/** Collapse polygons and lines to a representative point. */
function toPoints(input: FeatureCollection): FeatureCollection {
  const out: Feature[] = [];
  for (const f of input.features) {
    if (!f.geometry) continue;
    if (f.geometry.type === 'Point') { out.push(f); continue; }

    const coords: number[][] = [];
    const visit = (c: unknown): void => {
      if (!Array.isArray(c)) return;
      if (typeof c[0] === 'number') { coords.push(c as number[]); return; }
      for (const part of c) visit(part);
    };
    visit((f.geometry as { coordinates: unknown }).coordinates);
    if (!coords.length) continue;

    let x = 0, y = 0;
    for (const c of coords) { x += c[0]; y += c[1]; }
    out.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [x / coords.length, y / coords.length] },
      properties: f.properties ?? {},
    } as Feature);
  }
  return { type: 'FeatureCollection', features: out } as FeatureCollection;
}

/**
 * OSM tags are verbose. Keep the ones that carry meaning for analysis and drop
 * the bookkeeping, so attribute tables and labels stay readable.
 */
const KEEP = [
  'name', 'name:en', 'amenity', 'healthcare', 'healthcare:speciality', 'operator',
  'operator:type', 'emergency', 'beds', 'capacity', 'highway', 'maxspeed', 'oneway',
  'surface', 'lanes', 'building', 'landuse', 'admin_level', 'boundary', 'population',
  'addr:city', 'addr:street', 'phone', 'website', 'opening_hours', 'cuisine', 'brand',
];

export function tidyProperties(fcIn: FeatureCollection, extra: Record<string, unknown> = {}): FeatureCollection {
  for (const f of fcIn.features) {
    const src = (f.properties ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of KEEP) if (src[k] !== undefined) out[k] = src[k];
    if (!out.name && src['name:en']) out.name = src['name:en'];
    if (src.id) out.osm_id = src.id;
    f.properties = { ...out, ...extra };
  }
  return fcIn;
}
