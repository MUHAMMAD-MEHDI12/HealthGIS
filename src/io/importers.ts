import Papa from 'papaparse';
import shp from 'shpjs';
import { kml, gpx } from '@tmcw/togeojson';
import type { Feature, FeatureCollection, Geometry } from 'geojson';

export interface ImportedLayer {
  name: string;
  data: FeatureCollection;
}

const LAT_KEYS = ['lat', 'latitude', 'y', 'ycoord', 'y_coord', 'lat_dd', 'point_y'];
const LON_KEYS = ['lon', 'lng', 'long', 'longitude', 'x', 'xcoord', 'x_coord', 'lon_dd', 'point_x'];

export async function importFile(file: File): Promise<ImportedLayer[]> {
  const name = file.name.replace(/\.[^.]+$/, '');
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';

  switch (ext) {
    case 'geojson':
    case 'json':
      return [{ name, data: normalise(JSON.parse(await file.text())) }];
    case 'csv':
    case 'txt':
      return [{ name, data: fromCsv(await file.text()) }];
    case 'kml':
      return [{ name, data: normalise(kml(parseXml(await file.text())) as FeatureCollection) }];
    case 'gpx':
      return [{ name, data: normalise(gpx(parseXml(await file.text())) as FeatureCollection) }];
    case 'zip':
      return await fromShapefileZip(file, name);
    default:
      throw new Error(`Unsupported file type: .${ext}`);
  }
}

function parseXml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.querySelector('parsererror')) throw new Error('The XML in this file could not be parsed.');
  return doc;
}

async function fromShapefileZip(file: File, name: string): Promise<ImportedLayer[]> {
  const buf = await file.arrayBuffer();
  const result = await shp(buf);
  const parts = Array.isArray(result) ? result : [result];
  return parts.map((p, i) => ({
    name: (p as FeatureCollection & { fileName?: string }).fileName ?? (parts.length > 1 ? `${name} ${i + 1}` : name),
    data: normalise(p as FeatureCollection),
  }));
}

function fromCsv(text: string): FeatureCollection {
  const parsed = Papa.parse<Record<string, unknown>>(text, {
    header: true,
    dynamicTyping: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim(),
  });
  if (!parsed.data.length) throw new Error('No rows found in this CSV.');

  const headers = Object.keys(parsed.data[0] ?? {});
  const latKey = pickKey(headers, LAT_KEYS);
  const lonKey = pickKey(headers, LON_KEYS);

  if (!latKey || !lonKey) {
    // A WKT column is the other common shape for tabular geometry.
    const wktKey = headers.find((h) => /^(wkt|geom|geometry|the_geom)$/i.test(h.trim()));
    if (wktKey) return fromWkt(parsed.data, wktKey);
    throw new Error(
      `No coordinate columns found. Expected latitude (${LAT_KEYS.slice(0, 3).join(', ')}…) and longitude (${LON_KEYS.slice(0, 3).join(', ')}…), or a WKT column.`,
    );
  }

  const features: Feature[] = [];
  let skipped = 0;
  for (const row of parsed.data) {
    const lat = Number(row[latKey]);
    const lon = Number(row[lonKey]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      skipped++;
      continue;
    }
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: { ...row },
    } as Feature);
  }
  if (!features.length) throw new Error('Coordinate columns were found but no row held a valid pair.');
  if (skipped) console.warn(`[HealthGIS] ${skipped} CSV row(s) skipped — invalid coordinates.`);
  return { type: 'FeatureCollection', features } as FeatureCollection;
}

function fromWkt(rows: Record<string, unknown>[], key: string): FeatureCollection {
  const features: Feature[] = [];
  for (const row of rows) {
    const g = parsePointWkt(String(row[key] ?? ''));
    if (!g) continue;
    features.push({ type: 'Feature', geometry: g, properties: { ...row } } as Feature);
  }
  if (!features.length) throw new Error('The WKT column held no readable POINT geometry.');
  return { type: 'FeatureCollection', features } as FeatureCollection;
}

function parsePointWkt(s: string): Geometry | null {
  const m = /POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i.exec(s);
  if (!m) return null;
  return { type: 'Point', coordinates: [Number(m[1]), Number(m[2])] };
}

function pickKey(headers: string[], candidates: string[]): string | null {
  const lower = headers.map((h) => h.toLowerCase().replace(/[\s_-]/g, ''));
  for (const c of candidates) {
    const i = lower.indexOf(c.replace(/[\s_-]/g, ''));
    if (i >= 0) return headers[i];
  }
  return null;
}

/** Accept a bare geometry, a single Feature or a FeatureCollection. */
export function normalise(input: unknown): FeatureCollection {
  const obj = input as { type?: string; features?: unknown[] };
  if (!obj || typeof obj !== 'object' || !obj.type) {
    throw new Error('This file is not valid GeoJSON.');
  }
  if (obj.type === 'FeatureCollection') {
    const fcIn = input as FeatureCollection;
    return {
      type: 'FeatureCollection',
      features: fcIn.features.filter((f) => f && f.geometry).map((f) => ({
        type: 'Feature',
        geometry: f.geometry,
        properties: (f.properties ?? {}) as Record<string, unknown>,
      })),
    } as FeatureCollection;
  }
  if (obj.type === 'Feature') {
    const f = input as Feature;
    return { type: 'FeatureCollection', features: [f] } as FeatureCollection;
  }
  return {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', geometry: input as Geometry, properties: {} }],
  } as FeatureCollection;
}
