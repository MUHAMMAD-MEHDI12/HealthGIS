import type { FeatureCollection } from 'geojson';
import { downloadBlob, fieldsOf, repPoint } from '../util';

export function exportGeoJSON(fcIn: FeatureCollection, name: string): void {
  downloadBlob(JSON.stringify(fcIn, null, 2), `${slug(name)}.geojson`, 'application/geo+json');
}

export function exportCSV(fcIn: FeatureCollection, name: string): void {
  const fields = fieldsOf(fcIn);
  const header = ['longitude', 'latitude', ...fields];
  const lines = [header.map(csvCell).join(',')];

  for (const f of fcIn.features) {
    const p = repPoint(f);
    const props = (f.properties ?? {}) as Record<string, unknown>;
    const row = [
      p ? p[0].toFixed(6) : '',
      p ? p[1].toFixed(6) : '',
      ...fields.map((k) => props[k]),
    ];
    lines.push(row.map(csvCell).join(','));
  }

  downloadBlob(lines.join('\n'), `${slug(name)}.csv`, 'text/csv;charset=utf-8');
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const slug = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'layer';
