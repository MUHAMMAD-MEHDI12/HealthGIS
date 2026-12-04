import { store } from '../state';
import type { LayoutElement } from '../types';
import { escapeHtml } from '../map/mapView';

type Field =
  | { k: string; label: string; type: 'text' | 'textarea' | 'color' | 'number' }
  | { k: string; label: string; type: 'select'; options: [string, string][] }
  | { k: string; label: string; type: 'range'; min: number; max: number; step: number }
  | { k: string; label: string; type: 'check' };

const FONTS: [string, string][] = [
  ['Helvetica, Arial, sans-serif', 'Helvetica / Arial'],
  ['Inter, system-ui, sans-serif', 'Inter'],
  ['"Segoe UI", system-ui, sans-serif', 'Segoe UI'],
  ['Georgia, "Times New Roman", serif', 'Georgia'],
  ['"Times New Roman", Times, serif', 'Times New Roman'],
  ['"Palatino Linotype", Palatino, serif', 'Palatino'],
  ['Garamond, Georgia, serif', 'Garamond'],
  ['Tahoma, Verdana, sans-serif', 'Tahoma'],
  ['Verdana, Geneva, sans-serif', 'Verdana'],
  ['"Trebuchet MS", sans-serif', 'Trebuchet MS'],
  ['"Courier New", monospace', 'Courier New'],
  ['"Lucida Console", monospace', 'Lucida Console'],
];

const WEIGHTS: [string, string][] = [
  ['300', 'Light'], ['400', 'Regular'], ['500', 'Medium'],
  ['600', 'Semibold'], ['700', 'Bold'], ['800', 'Extra bold'],
];

const TRANSFORMS: [string, string][] = [
  ['none', 'Normal'], ['uppercase', 'UPPERCASE'],
  ['lowercase', 'lowercase'], ['capitalize', 'Capitalise'],
];

const ALIGN: [string, string][] = [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']];

const BASEMAP_OPTS: [string, string][] = [
  ['esri-topo', 'Topographic'],
  ['esri-terrain', 'Terrain & shaded relief'],
  ['esri-gray', 'Light Grey Canvas'],
  ['esri-street', 'Street Map'],
  ['esri-imagery', 'Satellite Imagery'],
  ['esri-dark', 'Dark Grey Canvas'],
  ['osm', 'OpenStreetMap'],
  ['osm-hot', 'OpenStreetMap Humanitarian'],
  ['opentopo', 'OpenTopoMap'],
  ['none', 'None (white)'],
];

function fieldsFor(el: LayoutElement): Field[] {
  switch (el.kind) {
    case 'title':
    case 'subtitle':
    case 'text':
    case 'credits':
      return [
        { k: 'text', label: 'Text', type: 'textarea' },
        { k: 'font', label: 'Font', type: 'select', options: FONTS },
        { k: 'size', label: 'Size (pt)', type: 'number' },
        { k: 'weight', label: 'Weight', type: 'select', options: WEIGHTS },
        { k: 'italic', label: 'Italic', type: 'check' },
        { k: 'underline', label: 'Underline', type: 'check' },
        { k: 'transform', label: 'Capitalisation', type: 'select', options: TRANSFORMS },
        { k: 'color', label: 'Colour', type: 'color' },
        { k: 'align', label: 'Align', type: 'select', options: ALIGN },
        { k: 'letterSpacing', label: 'Letter spacing (pt)', type: 'number' },
        { k: 'lineHeight', label: 'Line height', type: 'number' },
        { k: 'bg', label: 'Background', type: 'text' },
      ];
    case 'map':
    case 'inset':
      return [
        { k: 'basemap', label: 'Basemap', type: 'select', options: BASEMAP_OPTS },
        { k: 'borderWidth', label: 'Border width', type: 'number' },
        { k: 'borderColor', label: 'Border colour', type: 'color' },
        { k: 'zoom', label: 'Zoom level', type: 'number' },
      ];
    case 'legend':
      return [
        { k: 'title', label: 'Heading', type: 'text' },
        { k: 'size', label: 'Size (pt)', type: 'number' },
        { k: 'color', label: 'Text colour', type: 'color' },
        { k: 'bg', label: 'Background', type: 'text' },
        { k: 'borderColor', label: 'Border colour', type: 'color' },
        { k: 'borderWidth', label: 'Border width', type: 'number' },
        { k: 'font', label: 'Font', type: 'select', options: FONTS },
      ];
    case 'scalebar':
      return [
        { k: 'style', label: 'Style', type: 'select', options: [['alternating', 'Alternating'], ['solid', 'Solid'], ['line', 'Line ticks']] },
        { k: 'divisions', label: 'Divisions', type: 'number' },
        { k: 'barHeight', label: 'Bar height (px)', type: 'number' },
        { k: 'size', label: 'Label size (pt)', type: 'number' },
        { k: 'color', label: 'Colour', type: 'color' },
        { k: 'showScale', label: 'Show scale ratio', type: 'check' },
      ];
    case 'north':
      return [
        { k: 'variant', label: 'Style', type: 'select', options: [['arrow', 'Solid arrow'], ['split', 'Split arrow'], ['star', 'Compass star'], ['simple', 'Simple'], ['circle', 'Circled']] },
        { k: 'color', label: 'Colour', type: 'color' },
        { k: 'size', label: 'Letter size (pt)', type: 'number' },
        { k: 'rotation', label: 'Rotation (°)', type: 'range', min: -180, max: 180, step: 1 },
        { k: 'showN', label: 'Show “N”', type: 'check' },
      ];
    case 'graticule':
      return [
        { k: 'divisions', label: 'Divisions', type: 'number' },
        { k: 'color', label: 'Colour', type: 'color' },
        { k: 'dash', label: 'Line style', type: 'select', options: [['dashed', 'Dashed'], ['solid', 'Solid'], ['dotted', 'Dotted']] },
      ];
    case 'table':
      return [
        { k: 'layerId', label: 'Layer', type: 'select', options: store.layers.map((l) => [l.id, l.name] as [string, string]) },
        { k: 'rows', label: 'Max rows', type: 'number' },
        { k: 'cols', label: 'Max columns', type: 'number' },
        { k: 'size', label: 'Size (pt)', type: 'number' },
      ];
    case 'rect':
      return [
        { k: 'fill', label: 'Fill', type: 'text' },
        { k: 'borderColor', label: 'Border colour', type: 'color' },
        { k: 'borderWidth', label: 'Border width', type: 'number' },
        { k: 'radius', label: 'Corner radius', type: 'number' },
      ];
    case 'neatline':
      return [
        { k: 'borderColor', label: 'Colour', type: 'color' },
        { k: 'borderWidth', label: 'Inner width', type: 'number' },
        { k: 'outlineWidth', label: 'Outer width', type: 'number' },
        { k: 'offset', label: 'Gap (px)', type: 'number' },
      ];
    case 'line':
      return [
        { k: 'color', label: 'Colour', type: 'color' },
        { k: 'weight', label: 'Weight', type: 'number' },
        { k: 'dash', label: 'Style', type: 'select', options: [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted']] },
      ];
    case 'image':
      return [{ k: 'fit', label: 'Fit', type: 'select', options: [['contain', 'Contain'], ['cover', 'Cover'], ['fill', 'Stretch']] }];
    default:
      return [];
  }
}

export function renderProperties(host: HTMLElement, onChange: () => void): void {
  const el = store.element(store.selectedElementId);
  if (!el) {
    host.className = 'note';
    host.textContent = 'Select an element on the page.';
    return;
  }
  host.className = '';

  const geom = `
    <div class="sym-row"><label>X (mm)</label><input type="number" data-geom="x" value="${el.x.toFixed(1)}" step="1"></div>
    <div class="sym-row"><label>Y (mm)</label><input type="number" data-geom="y" value="${el.y.toFixed(1)}" step="1"></div>
    <div class="sym-row"><label>Width</label><input type="number" data-geom="w" value="${el.w.toFixed(1)}" step="1"></div>
    <div class="sym-row"><label>Height</label><input type="number" data-geom="h" value="${el.h.toFixed(1)}" step="1"></div>`;

  const rows = fieldsFor(el).map((f) => {
    const v = el.props[f.k];
    switch (f.type) {
      case 'textarea':
        return `<label>${f.label}<textarea class="control" rows="3" data-prop="${f.k}">${escapeHtml(String(v ?? ''))}</textarea></label>`;
      case 'select':
        return `<div class="sym-row"><label>${f.label}</label><select data-prop="${f.k}">${
          f.options.map(([val, lab]) => `<option value="${escapeHtml(val)}"${String(v) === val ? ' selected' : ''}>${escapeHtml(lab)}</option>`).join('')
        }</select></div>`;
      case 'color':
        return `<div class="sym-row"><label>${f.label}</label><input type="color" data-prop="${f.k}" value="${toHex(String(v ?? '#111111'))}"></div>`;
      case 'range':
        return `<div class="sym-row"><label>${f.label}</label><input type="range" data-prop="${f.k}" min="${f.min}" max="${f.max}" step="${f.step}" value="${Number(v ?? 0)}"></div>`;
      case 'check':
        return `<label class="check-row"><input type="checkbox" data-prop="${f.k}"${v === false ? '' : v ? ' checked' : ''}><span>${f.label}</span></label>`;
      case 'number':
        return `<div class="sym-row"><label>${f.label}</label><input type="number" data-prop="${f.k}" value="${Number(v ?? 0)}" step="0.5"></div>`;
      default:
        return `<div class="sym-row"><label>${f.label}</label><input type="text" data-prop="${f.k}" value="${escapeHtml(String(v ?? ''))}"></div>`;
    }
  }).join('');

  const imageBtn = el.kind === 'image'
    ? '<button class="btn" id="pick-image">Choose image…</button><input type="file" id="image-input" accept="image/*" hidden>'
    : '';

  host.innerHTML = `
    <div class="note" style="margin-bottom:8px;text-transform:capitalize;">${el.kind} element</div>
    ${geom}
    <div style="height:1px;background:var(--line-soft);margin:10px 0;"></div>
    ${rows}
    ${imageBtn}`;

  host.querySelectorAll<HTMLInputElement>('[data-geom]').forEach((input) => {
    input.addEventListener('input', () => {
      const key = input.dataset.geom as 'x' | 'y' | 'w' | 'h';
      const n = Number(input.value);
      if (Number.isFinite(n)) { el[key] = n; onChange(); }
    });
  });

  host.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('[data-prop]').forEach((input) => {
    const ev = input instanceof HTMLSelectElement ? 'change' : 'input';
    input.addEventListener(ev, () => {
      const key = input.dataset.prop!;
      if (input instanceof HTMLInputElement && input.type === 'checkbox') el.props[key] = input.checked;
      else if (input instanceof HTMLInputElement && (input.type === 'number' || input.type === 'range')) el.props[key] = Number(input.value);
      else el.props[key] = input.value;
      onChange();
    });
  });

  host.querySelector('#pick-image')?.addEventListener('click', () => {
    host.querySelector<HTMLInputElement>('#image-input')?.click();
  });
  host.querySelector<HTMLInputElement>('#image-input')?.addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { el.props.src = reader.result as string; onChange(); };
    reader.readAsDataURL(file);
  });
}

function toHex(v: string): string {
  if (/^#[0-9a-f]{6}$/i.test(v)) return v;
  if (/^#[0-9a-f]{3}$/i.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  return '#111111';
}
