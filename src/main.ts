import './style.css';
import L from 'leaflet';
import { store } from './state';
import { MapView, escapeHtml, resolveBasemapKey } from './map/mapView';
import { LayoutComposer } from './layout/composer';
import { renderProperties } from './ui/properties';
import { importFile } from './io/importers';
import { exportCSV, exportGeoJSON } from './io/exporters';
import { demoLayers } from './data/demo';
import {
  OSM_PRESETS, bboxAreaKm2, fetchOsm, searchPlace, tidyProperties,
  type BBox, type OsmPreset,
} from './io/osm';
import { selectWithin } from './analysis/outbreak';
import { bboxOf } from './util';
import { nearestFacility } from './analysis/tools';
import { renderToolbox } from './ui/toolbox';
import { cancelWork, runInWorker } from './analysis/runner';
import { History, clearSession, loadSession, scheduleSave, type SavedSession } from './io/persist';
import type { Feature } from 'geojson';
import { Digitizer, type DrawShape } from './map/digitize';
import type { ElementKind, Layer, Orientation, PageSize } from './types';
import {
  RAMPS, busy, busyMessage, busyReset, fieldsOf, fmt, metresLabel,
  nextFrame, numericFieldsOf, toast,
} from './util';

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

const mapView = new MapView(document.getElementById('map')!);
const composer = new LayoutComposer(document.getElementById('page')!);
// Exposed so automated checks can convert coordinates to screen positions;
// the canvas renderer draws no DOM node per feature to target instead.
(window as unknown as Record<string, unknown>).__hgMapForTest = mapView.map;

composer.viewProvider = () => {
  const c = mapView.map.getCenter();
  return { lat: c.lat, lng: c.lng, zoom: mapView.map.getZoom() };
};
composer.setViewProvider(() => {
  const c = mapView.map.getCenter();
  return { lat: c.lat, lng: c.lng, zoom: mapView.map.getZoom() };
});
let probeActive = false;

store.subscribe(() => {
  renderLayerList();
  renderDigitizeTargets();
  renderExtentOptions();
  renderGeoSelects();
  renderAnalysisExtent();
  renderLayerSelects();
  renderSymbology();
  renderElementList();
  renderProperties(document.getElementById('element-props')!, () => {
    composer.render();
    renderElementList();
    syncTitleFields();
  });
  syncTitleFields();
});

/* ------------------------------------------------------------------ */
/* Mode switching                                                      */
/* ------------------------------------------------------------------ */

document.querySelectorAll<HTMLButtonElement>('.mode-switch button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.mode!;
    document.querySelectorAll('.mode-switch button').forEach((b) => b.classList.toggle('active', b === btn));
    document.getElementById('map-mode')!.classList.toggle('active', mode === 'map');
    document.getElementById('layout-mode')!.classList.toggle('active', mode === 'layout');

    if (mode === 'map') {
      setTimeout(() => mapView.map.invalidateSize(), 50);
    } else {
      if (!store.elements.length) seedDefaultLayout();
      composer.refreshFrames();
      setTimeout(() => { composer.fitPage(); composer.invalidateFrames(); }, 60);
    }
  });
});

document.querySelectorAll<HTMLButtonElement>('.panel-tabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const panel = btn.dataset.panel!;
    document.querySelectorAll('.panel-tabs button').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll<HTMLElement>('[data-panel-body]').forEach((body) => {
      body.classList.toggle('hidden', body.dataset.panelBody !== panel);
    });
  });
});

/* ------------------------------------------------------------------ */
/* Layer list                                                          */
/* ------------------------------------------------------------------ */

/** The colour a layer actually draws with — stroke when it has no visible fill. */
function swatchColour(l: Layer): string {
  if (l.kind === 'line' || l.style.fillOpacity < 0.05) return l.style.color;
  return l.style.fillColor;
}

function renderLayerList(): void {
  const host = document.getElementById('layer-list')!;
  if (!store.layers.length) {
    host.innerHTML = '<li class="note" style="padding:4px 2px;">No layers yet — add data or load the demo set.</li>';
    return;
  }

  host.innerHTML = store.layers.map((l) => `
    <li class="layer-item${store.selectedLayerId === l.id ? ' selected' : ''}" data-id="${l.id}" draggable="true">
      <span class="layer-vis" data-act="vis">${l.visible ? '&#9679;' : '&#9675;'}</span>
      <span class="layer-swatch" style="background:${swatchColour(l)}"></span>
      <span class="layer-name" title="${escapeHtml(l.name)}">${escapeHtml(l.name)}</span>
      <span class="layer-count">${l.data.features.length}</span>
      <button class="layer-del" data-act="del" title="Remove layer">&times;</button>
    </li>`).join('');

  host.querySelectorAll<HTMLElement>('.layer-item').forEach((node) => {
    const id = node.dataset.id!;
    node.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).dataset.act;
      const layer = store.layer(id);
      if (!layer) return;
      if (act === 'vis') { layer.visible = !layer.visible; store.emit(); mapView.render(); return; }
      if (act === 'del') { remember(); store.removeLayer(id); mapView.render(); return; }
      store.selectedLayerId = id;
      store.emit();
    });
    node.addEventListener('dblclick', () => {
      const layer = store.layer(id);
      if (layer) mapView.zoomTo(layer);
    });
    node.addEventListener('dragstart', (e) => e.dataTransfer?.setData('text/plain', id));
    node.addEventListener('dragover', (e) => { e.preventDefault(); node.classList.add('drag-over'); });
    node.addEventListener('dragleave', () => node.classList.remove('drag-over'));
    node.addEventListener('drop', (e) => {
      e.preventDefault();
      node.classList.remove('drag-over');
      const from = e.dataTransfer?.getData('text/plain');
      if (from && from !== id) { remember(); store.moveLayer(from, id); mapView.render(); }
    });
  });
}

/* ------------------------------------------------------------------ */
/* Layer dropdowns                                                     */
/* ------------------------------------------------------------------ */

const SELECTS: Array<{ id: string; kinds: Layer['kind'][]; allowNone?: boolean }> = [
  { id: 'np-layer', kinds: ['point'] },
  { id: 'export-layer', kinds: ['point', 'line', 'polygon'] },
  { id: 'table-layer-select', kinds: ['point', 'line', 'polygon'] },
];

function renderLayerSelects(): void {
  for (const def of SELECTS) {
    const sel = document.getElementById(def.id) as HTMLSelectElement | null;
    if (!sel) continue;
    const prev = sel.value;
    const options = store.byKind(def.kinds);
    sel.innerHTML =
      (def.allowNone ? '<option value="">— bounding box of facilities —</option>' : '') +
      options.map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('');
    if (options.some((l) => l.id === prev)) sel.value = prev;
    if (!options.length && !def.allowNone) sel.innerHTML = '<option value="">— no suitable layer —</option>';
  }
}

const pick = (id: string): Layer | undefined =>
  store.layer((document.getElementById(id) as HTMLSelectElement | null)?.value ?? null);

/* ------------------------------------------------------------------ */
/* Symbology                                                           */
/* ------------------------------------------------------------------ */

function renderSymbology(): void {
  const host = document.getElementById('symbology')!;
  const empty = document.getElementById('symbology-empty')!;
  const layer = store.layer(store.selectedLayerId);

  if (!layer) { host.classList.add('hidden'); empty.classList.remove('hidden'); return; }
  host.classList.remove('hidden'); empty.classList.add('hidden');

  const s = layer.style;
  const fields = fieldsOf(layer.data);
  const numeric = numericFieldsOf(layer.data);

  host.innerHTML = `
    <div class="note" style="margin-bottom:8px;">${escapeHtml(layer.name)} · ${layer.kind} · ${layer.data.features.length} features</div>
    <div class="sym-row"><label>Stroke</label><input type="color" data-s="color" value="${s.color}"></div>
    <div class="sym-row"><label>Fill</label><input type="color" data-s="fillColor" value="${s.fillColor}"></div>
    <div class="sym-row"><label>Fill opacity</label><input type="range" data-s="fillOpacity" min="0" max="1" step="0.05" value="${s.fillOpacity}"></div>
    <div class="sym-row"><label>Stroke width</label><input type="number" data-s="weight" min="0" max="12" step="0.5" value="${s.weight}"></div>
    ${layer.kind === 'point' ? `<div class="sym-row"><label>Point size</label><input type="number" data-s="radius" min="1" max="24" step="0.5" value="${s.radius}"></div>` : ''}
    <div class="sym-row"><label>Dash</label><select data-s="dashArray">
      <option value="">Solid</option><option value="6 4"${s.dashArray === '6 4' ? ' selected' : ''}>Dashed</option>
      <option value="2 4"${s.dashArray === '2 4' ? ' selected' : ''}>Dotted</option></select></div>
    <div class="sym-row"><label>Label field</label><select data-s="labelField">
      <option value="">None</option>
      ${fields.map((f) => `<option value="${escapeHtml(f)}"${s.labelField === f ? ' selected' : ''}>${escapeHtml(f)}</option>`).join('')}
    </select></div>
    <div class="sym-row"><label>Colour by</label><select data-s="classField">
      <option value="">Single colour</option>
      ${numeric.map((f) => `<option value="${escapeHtml(f)}"${s.classField === f ? ' selected' : ''}>${escapeHtml(f)}</option>`).join('')}
    </select></div>
    ${s.classField ? `<div class="sym-row"><label>Ramp</label><select data-s="classRamp">
      ${Object.keys(RAMPS).map((r) => `<option value="${r}"${s.classRamp === r ? ' selected' : ''}>${r}</option>`).join('')}
    </select></div>` : ''}
    <button class="btn" id="zoom-layer">Zoom to layer</button>`;

  host.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-s]').forEach((input) => {
    const ev = input instanceof HTMLSelectElement ? 'change' : 'input';
    input.addEventListener(ev, () => {
      const key = input.dataset.s as keyof typeof s;
      const raw = input.value;
      const numericKeys = ['fillOpacity', 'weight', 'radius', 'opacity'];
      (s as unknown as Record<string, unknown>)[key] = numericKeys.includes(key) ? Number(raw) : (raw || null);
      if (key === 'fillColor' || key === 'classField') store.emit();
      mapView.render();
      composer.refreshFrames();
    });
  });

  host.querySelector('#zoom-layer')?.addEventListener('click', () => mapView.zoomTo(layer));
}

/* ------------------------------------------------------------------ */
/* Statistics panel                                                    */
/* ------------------------------------------------------------------ */

function showStats(title: string, rows: [string, string][]): void {
  const host = document.getElementById('stats-box')!;
  host.className = '';
  host.innerHTML =
    `<div style="font-weight:600;margin-bottom:6px;font-size:12px;">${escapeHtml(title)}</div>` +
    rows.map(([k, v]) => `<div class="stat-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`).join('');
}

/* ------------------------------------------------------------------ */
/* Data import                                                         */
/* ------------------------------------------------------------------ */

const dropzone = document.getElementById('dropzone')!;
const fileInput = document.getElementById('file-input') as HTMLInputElement;

document.getElementById('browse-btn')!.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => { if (fileInput.files) void handleFiles([...fileInput.files]); });

for (const evt of ['dragenter', 'dragover']) {
  dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.add('hover'); });
}
for (const evt of ['dragleave', 'drop']) {
  dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.remove('hover'); });
}
dropzone.addEventListener('drop', (e) => {
  const files = (e as DragEvent).dataTransfer?.files;
  if (files?.length) void handleFiles([...files]);
});
// Dropping anywhere on the map works too.
document.getElementById('map-container')!.addEventListener('dragover', (e) => e.preventDefault());
document.getElementById('map-container')!.addEventListener('drop', (e) => {
  e.preventDefault();
  const files = (e as DragEvent).dataTransfer?.files;
  if (files?.length) void handleFiles([...files]);
});

async function handleFiles(files: File[]): Promise<void> {
  remember();
  busy(true, 'Reading files…');
  await nextFrame();
  try {
    for (const file of files) {
      try {
        const parts = await importFile(file);
        for (const p of parts) {
          if (!p.data.features.length) { toast(`${file.name} held no features.`, 'warn'); continue; }
          const layer = store.addLayer(p.name, p.data);
          toast(`Added “${layer.name}” — ${layer.data.features.length} features.`);
          mapView.render();
          mapView.zoomTo(layer);
        }
      } catch (err) {
        toast(`${file.name}: ${(err as Error).message}`, 'error', 6000);
      }
    }
  } finally {
    busy(false);
    fileInput.value = '';
  }
}

document.getElementById('load-demo')!.addEventListener('click', () => {
  remember();
  for (const d of demoLayers().reverse()) {
    store.addLayer(d.name, d.data, undefined, { style: d.style as never, visible: d.visible });
  }
  mapView.render();
  const first = store.layers.find((l) => l.name.startsWith('Study area'));
  if (first) mapView.zoomTo(first);
  toast('Demo data loaded. Coordinates are approximate — replace before publishing.', 'warn', 7000);
});

document.getElementById('clear-all')!.addEventListener('click', () => {
  remember();
  void clearSession();
  store.clearLayers();
  mapView.render();
  composer.refreshFrames();
});


/* ------------------------------------------------------------------ */
/* Place search and OpenStreetMap download                             */
/* ------------------------------------------------------------------ */

const selectedPresets = new Set<string>(['hospitals', 'roads_drive']);

function renderOsmPresets(): void {
  const host = document.getElementById('osm-presets')!;
  host.innerHTML = OSM_PRESETS.map((p) => `
    <label class="osm-chip${selectedPresets.has(p.id) ? ' on' : ''}" data-id="${p.id}" title="${escapeHtml(p.hint)}">
      <input type="checkbox"${selectedPresets.has(p.id) ? ' checked' : ''} />
      <span>${escapeHtml(p.label)}</span>
    </label>`).join('');

  host.querySelectorAll<HTMLElement>('.osm-chip').forEach((chip) => {
    const input = chip.querySelector('input') as HTMLInputElement;
    input.addEventListener('change', () => {
      const id = chip.dataset.id!;
      if (input.checked) selectedPresets.add(id); else selectedPresets.delete(id);
      chip.classList.toggle('on', input.checked);
    });
  });
}
renderOsmPresets();

const osmExtent = document.getElementById('osm-extent') as HTMLSelectElement;

/** Keep the extent dropdown listing every polygon layer that could bound a download. */
function renderExtentOptions(): void {
  const prev = osmExtent.value;
  const polys = store.layers.filter((l) => l.kind === 'polygon' || l.kind === 'mixed');
  osmExtent.innerHTML =
    '<option value="view">Current map view</option>' +
    polys.map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('');
  if (prev && [...osmExtent.options].some((o) => o.value === prev)) osmExtent.value = prev;
}

/** The polygon layer bounding the download, or null when using the viewport. */
function extentLayer(): ReturnType<typeof store.layer> {
  return osmExtent.value === 'view' ? undefined : store.layer(osmExtent.value);
}

function currentBBox(): BBox {
  const chosen = extentLayer();
  if (chosen && chosen.data.features.length) {
    const [west, south, east, north] = bboxOf(chosen.data);
    if (Number.isFinite(west)) return { south, west, north, east };
  }
  const b = mapView.map.getBounds();
  return { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() };
}

function updateAreaBadge(): void {
  const el = document.getElementById('osm-area');
  if (!el) return;
  const chosen = extentLayer();
  const km2 = bboxAreaKm2(currentBBox());
  if (chosen) {
    el.textContent = `${fmt(km2, 0)} km² — ${chosen.name}`;
    el.style.color = km2 > 2500 ? 'var(--warn)' : 'var(--accent)';
    return;
  }
  if (km2 > 10000) {
    el.textContent = 'zoom in to download';
    el.style.color = 'var(--warn)';
  } else {
    el.textContent = `${fmt(km2, 0)} km² in view`;
    el.style.color = km2 > 2500 ? 'var(--warn)' : '';
  }
}
mapView.map.on('moveend zoomend', updateAreaBadge);
updateAreaBadge();

const placeInput = document.getElementById('place-search') as HTMLInputElement;
const placeResults = document.getElementById('place-results')!;

async function doPlaceSearch(): Promise<void> {
  const q = placeInput.value.trim();
  if (q.length < 2) { toast('Type a place name first.', 'warn'); return; }
  busy(true, 'Searching…');
  try {
    const hits = await searchPlace(q);
    if (!hits.length) { toast(`Nothing found for “${q}”.`, 'warn'); placeResults.classList.add('hidden'); return; }
    placeResults.classList.remove('hidden');
    placeResults.innerHTML = hits.map((h, i) => `
      <li class="layer-item" data-i="${i}">
        <span class="place-hit">${escapeHtml(h.name.split(',').slice(0, 3).join(', '))}
          <small>${escapeHtml(h.type)} · ${escapeHtml(h.name.split(',').slice(-2).join(',').trim())}</small>
        </span>
      </li>`).join('');
    placeResults.querySelectorAll<HTMLElement>('.layer-item').forEach((node) => {
      node.addEventListener('click', () => {
        const h = hits[Number(node.dataset.i)];
        mapView.map.fitBounds([[h.bbox[0], h.bbox[1]], [h.bbox[2], h.bbox[3]]], { maxZoom: 14 });
        placeResults.classList.add('hidden');
        placeInput.value = h.name.split(',')[0];
        setTimeout(updateAreaBadge, 400);
      });
    });
  } catch (err) {
    toast(`Place search failed: ${(err as Error).message}`, 'error', 7000);
  } finally {
    busyReset();
  }
}

document.getElementById('place-go')!.addEventListener('click', () => void doPlaceSearch());
placeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') void doPlaceSearch(); });

const clipToShape = document.getElementById('osm-clip') as HTMLInputElement;
osmExtent.addEventListener('change', updateAreaBadge);

document.getElementById('osm-fetch')!.addEventListener('click', async () => {
  const presets = OSM_PRESETS.filter((p) => selectedPresets.has(p.id));
  if (!presets.length) { toast('Tick at least one data type.', 'warn'); return; }

  const bbox = currentBBox();
  const km2 = bboxAreaKm2(bbox);
  if (km2 > 10000) {
    toast(`That view covers ${fmt(km2, 0)} km² — too large for Overpass. Zoom in and try again.`, 'error', 8000);
    return;
  }
  if (km2 > 2500 && !confirm(`This view covers about ${fmt(km2, 0)} km². Large downloads often time out. Continue?`)) return;

  busy(true, 'Contacting OpenStreetMap…');
  let added = 0;
  try {
    for (const preset of presets) {
      busyMessage(`Downloading ${preset.label.toLowerCase()}…`);
      await nextFrame();
      try {
        const raw = await fetchOsm(preset, bbox, {
          onProgress: (m) => busyMessage(`${preset.label}: ${m}`),
        });
        let data = tidyProperties(raw, { source: 'OpenStreetMap contributors (ODbL)' });

        // When the extent came from a drawn shape, the bounding box is only an
        // approximation of it — clip back to the shape itself.
        const shape = extentLayer();
        if (shape && clipToShape.checked && preset.centroid) {
          const before = data.features.length;
          data = selectWithin(data, shape.data);
          if (before !== data.features.length) {
            toast(`${preset.label}: ${before - data.features.length} outside the shape discarded.`);
          }
        }

        if (!data.features.length) {
          const km2 = bboxAreaKm2(bbox);
          toast(
            `No ${preset.label.toLowerCase()} in OpenStreetMap for this ${fmt(km2, 0)} km² area. ` +
            (km2 < 5
              ? 'Try a wider extent — or draw them yourself with the digitize tools if the area is unmapped.'
              : 'OpenStreetMap coverage varies: features can exist on the ground but never have been tagged. Drawing them yourself is often the only option.'),
            'warn', 9000);
          continue;
        }
        const suffix = shape ? ` (${shape.name})` : '';
        const layer = store.addLayer(preset.label + suffix, data, 'osm', { style: styleForPreset(preset) as never });
        added++;
        toast(`${layer.name}: ${data.features.length} features.`);
        mapView.render();
      } catch (err) {
        toast(`${preset.label}: ${(err as Error).message}`, 'error', 8000);
      }
    }
  } finally {
    busyReset();
  }
  if (added) {
    store.emit();
    mapView.render();
  }
});

/**
 * Cartography per OSM layer type.
 *
 * Every downloaded layer has to be obviously present the moment it arrives.
 * Muted styling reads well under analysis bands but is indistinguishable from
 * the basemap underneath — a road network drawn pale grey over a topographic
 * map looks like nothing downloaded at all.
 */
function styleForPreset(p: OsmPreset): Record<string, unknown> {
  switch (p.id) {
    case 'hospitals':   return { color: '#ffffff', fillColor: '#15803d', weight: 1.8, radius: 6, fillOpacity: 1 };
    case 'clinics':     return { color: '#ffffff', fillColor: '#0891b2', weight: 1.4, radius: 4.5, fillOpacity: 1 };
    case 'pharmacies':  return { color: '#ffffff', fillColor: '#7c3aed', weight: 1.3, radius: 4, fillOpacity: 1 };
    case 'schools':     return { color: '#ffffff', fillColor: '#b45309', weight: 1.3, radius: 4.2, fillOpacity: 1 };
    case 'fastfood':    return { color: '#ffffff', fillColor: '#ea580c', weight: 1.3, radius: 4, fillOpacity: 1 };
    case 'restaurants': return { color: '#ffffff', fillColor: '#be123c', weight: 1.3, radius: 3.8, fillOpacity: 1 };
    case 'roads_drive': return { color: '#2563eb', weight: 1.5, opacity: 0.9, fillOpacity: 0 };
    case 'roads_walk':  return { color: '#7c3aed', weight: 1.3, opacity: 0.9, fillOpacity: 0 };
    case 'buildings':   return { color: '#92400e', fillColor: '#d97706', weight: 0.4, fillOpacity: 0.55 };
    case 'landuse_residential': return { color: '#a16207', fillColor: '#fbbf24', weight: 0.8, fillOpacity: 0.3 };
    case 'admin':       return { color: '#1f2937', weight: 2, fillOpacity: 0, dashArray: '7 4' };
    case 'water':       return { color: '#0369a1', fillColor: '#38bdf8', weight: 1.2, fillOpacity: 0.65 };
    default:            return {};
  }
}

/* ------------------------------------------------------------------ */
/* Attribute table                                                     */
/* ------------------------------------------------------------------ */

document.getElementById('open-table')!.addEventListener('click', () => {
  const layer = pick('table-layer-select');
  if (!layer) { toast('No layer selected.', 'warn'); return; }
  const fields = fieldsOf(layer.data);
  const rows = layer.data.features.slice(0, 500);

  openModal(`${layer.name} — ${layer.data.features.length} features`, `
    <table class="attr">
      <thead><tr><th>#</th>${fields.map((f) => `<th>${escapeHtml(f)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((f, i) => {
        const p = (f.properties ?? {}) as Record<string, unknown>;
        return `<tr><td>${i + 1}</td>${fields.map((k) => `<td>${escapeHtml(String(p[k] ?? ''))}</td>`).join('')}</tr>`;
      }).join('')}</tbody>
    </table>
    ${layer.data.features.length > 500 ? '<p class="note" style="margin-top:10px;">Showing the first 500 rows.</p>' : ''}`);
});

function openModal(title: string, bodyHtml: string): void {
  const host = document.getElementById('modal-host')!;
  host.innerHTML = `<div class="modal">
    <div class="modal-head"><h2>${escapeHtml(title)}</h2><button class="modal-close">&times;</button></div>
    <div class="modal-body">${bodyHtml}</div></div>`;
  host.classList.remove('hidden');
  host.querySelector('.modal-close')!.addEventListener('click', () => host.classList.add('hidden'));
  host.addEventListener('click', (e) => { if (e.target === host) host.classList.add('hidden'); }, { once: true });
}

/* ------------------------------------------------------------------ */
/* Basemap & view controls                                             */
/* ------------------------------------------------------------------ */

(document.getElementById('basemap-select') as HTMLSelectElement).addEventListener('change', (e) => {
  mapView.setBasemap((e.target as HTMLSelectElement).value);
});
(document.getElementById('basemap-opacity') as HTMLInputElement).addEventListener('input', (e) => {
  mapView.setBasemapOpacity(Number((e.target as HTMLInputElement).value) / 100);
});
(document.getElementById('toggle-graticule') as HTMLInputElement).addEventListener('change', (e) => {
  mapView.toggleGraticule((e.target as HTMLInputElement).checked);
});
(document.getElementById('toggle-labels') as HTMLInputElement).addEventListener('change', (e) => {
  mapView.showLabels = (e.target as HTMLInputElement).checked;
  mapView.render();
});

document.getElementById('busy-cancel')!.addEventListener('click', () => {
  cancelWork();
  busyReset();
  toast('Analysis cancelled.', 'warn');
});

/** Run work behind the busy overlay, surfacing failures as a toast. */
async function run(label: string, fn: () => void): Promise<void> {
  busy(true, label);
  await nextFrame();
  try { fn(); }
  catch (err) { toast((err as Error).message, 'error', 7000); }
  finally { busy(false); }
}



/* ------------------------------------------------------------------ */
/* Session persistence and undo                                        */
/* ------------------------------------------------------------------ */

const history = new History();
let restoring = false;

function snapshot() {
  return { layers: store.layers, elements: store.elements, page: store.page };
}

/** Record the state before a change, so Ctrl+Z can return to it. */
function remember(): void {
  if (!restoring) history.push(snapshot());
}

function sessionState(): SavedSession {
  const c = mapView.map.getCenter();
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    layers: store.layers,
    elements: store.elements,
    page: store.page,
    view: {
      center: [c.lat, c.lng],
      zoom: mapView.map.getZoom(),
      basemap: (document.getElementById('basemap-select') as HTMLSelectElement).value,
    },
  };
}

function applySnapshot(snap: ReturnType<typeof snapshot>): void {
  restoring = true;
  store.layers = snap.layers;
  store.elements = snap.elements;
  store.page = snap.page;
  store.selectedLayerId = snap.layers[0]?.id ?? null;
  store.selectedElementId = null;
  store.emit();
  mapView.render();
  composer.render();
  restoring = false;
}

document.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement).tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement).isContentEditable) return;
  if (!(e.ctrlKey || e.metaKey)) return;

  const key = e.key.toLowerCase();
  if (key === 'z' && !e.shiftKey) {
    const prev = history.undo(snapshot());
    if (!prev) { toast('Nothing left to undo.', 'warn'); return; }
    applySnapshot(prev);
    toast('Undone.');
    e.preventDefault();
  } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
    const next = history.redo(snapshot());
    if (!next) { toast('Nothing to redo.', 'warn'); return; }
    applySnapshot(next);
    toast('Redone.');
    e.preventDefault();
  } else if (key === 's') {
    e.preventDefault();
    void saveProject();
    }
});

// Every change to the store is worth keeping; the save itself is debounced.
store.subscribe(() => {
  if (!restoring) scheduleSave(sessionState);
});
mapView.map.on('moveend zoomend', () => scheduleSave(sessionState, 4000));

async function restoreSession(): Promise<boolean> {
  const saved = await loadSession();
  if (!saved || !saved.layers?.length) return false;

  restoring = true;
  store.layers = saved.layers;
  store.elements = saved.elements ?? [];
  store.page = saved.page ?? store.page;
  store.selectedLayerId = saved.layers[0]?.id ?? null;

  (document.getElementById('page-size') as HTMLSelectElement).value = store.page.size;
  (document.getElementById('page-orientation') as HTMLSelectElement).value = store.page.orientation;
  composer.setPage(store.page.size, store.page.orientation);

  if (saved.view) {
    const key = resolveBasemapKey(saved.view.basemap);
    mapView.map.setView(saved.view.center, saved.view.zoom);
    mapView.setBasemap(key);
    (document.getElementById('basemap-select') as HTMLSelectElement).value = key;
  }

  store.emit();
  mapView.render();
  restoring = false;

  const when = new Date(saved.savedAt);
  const mins = Math.round((Date.now() - when.getTime()) / 60000);
  toast(
    `Restored your last session — ${saved.layers.length} layer(s), saved ${
      mins < 1 ? 'moments' : mins < 60 ? `${mins} minute${mins === 1 ? '' : 's'}` : `${Math.round(mins / 60)} hour(s)`
    } ago.`, 'ok', 8000);
  return true;
}

/* ------------------------------------------------------------------ */
/* Your location                                                       */
/* ------------------------------------------------------------------ */

let myPosition: [number, number] | null = null;

const geoResult = document.getElementById('geo-result')!;
const geoTarget = document.getElementById('geo-target') as HTMLSelectElement;
const geoRoads = document.getElementById('geo-roads') as HTMLSelectElement;

function renderGeoSelects(): void {
  const points = store.layers.filter((l) => l.kind === 'point');
  const lines = store.layers.filter((l) => l.kind === 'line');
  const prevT = geoTarget.value;
  const prevR = geoRoads.value;
  geoTarget.innerHTML = points.length
    ? points.map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('')
    : '<option value="">— no point layer —</option>';
  geoRoads.innerHTML = lines.length
    ? lines.map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('')
    : '<option value="">— no road layer —</option>';
  if (points.some((l) => l.id === prevT)) geoTarget.value = prevT;
  if (lines.some((l) => l.id === prevR)) geoRoads.value = prevR;
}

document.getElementById('geo-locate')!.addEventListener('click', () => {
  if (!navigator.geolocation) {
    toast('This browser does not offer location access.', 'error');
    return;
  }
  busy(true, 'Asking your browser for your location…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      busyReset();
      const { latitude, longitude, accuracy } = pos.coords;
      myPosition = [longitude, latitude];

      const existing = store.layers.find((l) => l.name === 'My location');
      if (existing) store.removeLayer(existing.id);

      const layer = store.addLayer('My location', {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [longitude, latitude] },
          properties: {
            name: 'My location',
            accuracy_m: Math.round(accuracy),
            recorded: new Date().toISOString(),
          },
        }],
      } as never, 'geolocation', {
        style: { color: '#ffffff', fillColor: '#2563eb', weight: 2.5, radius: 7, fillOpacity: 1 } as never,
      });

      mapView.render();
      mapView.map.setView([latitude, longitude], Math.max(mapView.map.getZoom(), 14));

      geoResult.classList.remove('hidden');
      geoResult.innerHTML = `
        <div>Found you at <b>${latitude.toFixed(5)}, ${longitude.toFixed(5)}</b></div>
        <div style="color:var(--text-3);margin-top:3px;">Accurate to about ${metresLabel(accuracy)}</div>`;
      toast(`Added “${layer.name}”.`);
    },
    (err) => {
      busyReset();
      const why =
        err.code === err.PERMISSION_DENIED ? 'You declined the location request. Allow it in the browser’s site settings to use this.'
        : err.code === err.POSITION_UNAVAILABLE ? 'Your device could not determine a position.'
        : 'The location request timed out.';
      toast(why, 'error', 8000);
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
  );
});

document.getElementById('geo-route')!.addEventListener('click', async () => {
  if (!myPosition) { toast('Find your location first.', 'warn'); return; }
  const target = store.layer(geoTarget.value);
  const roads = store.layer(geoRoads.value);
  if (!target || !roads) { toast('Choose a facility layer and a road layer.', 'warn'); return; }

  busy(true, 'Routing from your location…');
  try {
    const origin = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        geometry: { type: 'Point', coordinates: myPosition },
        properties: { name: 'My location' },
      }],
    } as never;

    const res = await runInWorker<{
      points: Feature[]; routes: Feature[]; unreachable: number; times: number[];
    }>({
      kind: 'networkNearest',
      origins: origin,
      facilities: target.data,
      roads: roads.data,
      mode: 'drive',
      nameField: null,
      routes: true,
    }, busyMessage);

    if (!res.routes.length) {
      toast('No route found — your location may be outside the road layer.', 'warn', 7000);
      return;
    }

    const route = res.routes[0];
    const props = (route.properties ?? {}) as Record<string, unknown>;
    const layer = store.addLayer(`Route to ${props.nearest_facility}`, {
      type: 'FeatureCollection', features: res.routes,
    } as never, 'geolocation', {
      style: { color: '#2563eb', weight: 3.5, opacity: 0.9, fillOpacity: 0, dashArray: '' } as never,
    });

    store.emit();
    mapView.render();
    mapView.zoomTo(layer);

    geoResult.classList.remove('hidden');
    geoResult.innerHTML = `
      <div>Nearest: <b>${escapeHtml(String(props.nearest_facility))}</b></div>
      <div>By road: <b>${metresLabel(Number(props.network_m))}</b></div>
      <div>Driving time: <b>${fmt(Number(props.travel_minutes), 1)} min</b></div>`;
    showStats('Route from your location', [
      ['Destination', String(props.nearest_facility)],
      ['Road distance', metresLabel(Number(props.network_m))],
      ['Driving time', `${fmt(Number(props.travel_minutes), 1)} min`],
    ]);
  } catch (err) {
    const message = (err as Error).message;
    if (message !== 'Cancelled.') toast(message, 'error', 8000);
  } finally {
    busyReset();
  }
});

/* ------------------------------------------------------------------ */
/* Toolbox                                                             */
/* ------------------------------------------------------------------ */

const analysisExtent = document.getElementById('analysis-extent') as HTMLSelectElement;

/** Keep the extent list showing every polygon layer that could bound analysis. */
function renderAnalysisExtent(): void {
  const prev = analysisExtent.value;
  const polys = store.layers.filter((l) => l.kind === 'polygon' || l.kind === 'mixed');
  analysisExtent.innerHTML =
    '<option value="all">Whole layer — no trimming</option>' +
    '<option value="view">Current map view</option>' +
    polys.map((l) => `<option value="${l.id}">Shape: ${escapeHtml(l.name)}</option>`).join('');
  if ([...analysisExtent.options].some((o) => o.value === prev)) analysisExtent.value = prev;
  else analysisExtent.value = 'view';
  updateExtentCount();
}

function analysisBox(): [number, number, number, number] | null {
  const v = analysisExtent.value;
  if (v === 'all') return null;
  if (v === 'view') {
    const b = mapView.map.getBounds();
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  }
  const layer = store.layer(v);
  if (!layer?.data.features.length) return null;
  const [west, south, east, north] = bboxOf(layer.data);
  return Number.isFinite(west) ? [west, south, east, north] : null;
}

function updateExtentCount(): void {
  const el = document.getElementById('extent-count');
  if (!el) return;
  const box = analysisBox();
  el.textContent = box ? `${fmt(bboxAreaKm2({ west: box[0], south: box[1], east: box[2], north: box[3] }), 0)} km²` : 'everything';
  el.style.color = box ? 'var(--accent)' : 'var(--text-3)';
}

analysisExtent.addEventListener('change', updateExtentCount);
mapView.map.on('moveend zoomend', updateExtentCount);

renderToolbox(document.getElementById('toolbox-host')!, {
  extent: analysisBox,
  setBusy: (on, message) => busy(on, message),
  onError: (message) => toast(message, 'error', 8000),
  onRun: (tool, output) => {
    if (output.layers?.length) remember();
    for (const out of output.layers ?? []) {
      if (!out.data.features.length) {
        toast(`${tool.name}: no features produced.`, 'warn');
        continue;
      }
      const layer = store.addLayer(out.name, out.data, tool.id, { style: out.style as never });
      toast(`${layer.name}: ${out.data.features.length} features.`);
    }
    if (output.stats) showStats(tool.name, output.stats);
    if (output.message) toast(output.message, 'warn', 8000);

    store.emit();
    mapView.render();
    composer.refreshFrames();

    const first = output.layers?.[0];
    if (first) {
      const added = store.layers.find((l) => l.name === first.name);
      if (added) mapView.zoomTo(added);
    }
  },
});

/* ------------------------------------------------------------------ */
/* Digitizing                                                          */
/* ------------------------------------------------------------------ */

const dzLabel = document.getElementById('dz-label') as HTMLInputElement;

const digitizer = new Digitizer(mapView.map, () => {
  mapView.render();
  composer.refreshFrames();
  renderDigitizeTargets();
});
digitizer.labelProvider = () => dzLabel.value;

function setDrawButton(active: HTMLElement | null): void {
  document.querySelectorAll<HTMLElement>('.dz-btn').forEach((b) => b.classList.toggle('on', b === active));
}

document.querySelectorAll<HTMLButtonElement>('.dz-btn[data-draw]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const shape = btn.dataset.draw as DrawShape;
    setEraseMode(false);
    if (btn.classList.contains('on')) { digitizer.stop(); setDrawButton(null); return; }
    digitizer.start(shape);
    setDrawButton(btn);
    const how =
      shape === 'Marker' ? 'Each click drops a point.'
      : shape === 'Circle' || shape === 'Rectangle' ? 'Click once to start, again to finish.'
      : shape === 'Line' ? 'Click each vertex, then double-click the last one to finish.'
      : 'Click each corner, then click the first corner again to close the shape.';
    toast(`${how} Shapes snap to nearby features.`, 'ok', 6000);
  });
});

const editBtn = document.getElementById('dz-edit')!;
editBtn.addEventListener('click', () => {
  const on = !editBtn.classList.contains('on');
  digitizer.stop();
  setDrawButton(on ? editBtn : null);
  digitizer.toggleEdit(on);
});

document.getElementById('dz-stop')!.addEventListener('click', () => {
  digitizer.stop();
  setDrawButton(null);
  setEraseMode(false);
});

const dzTarget = document.getElementById('dz-target') as HTMLSelectElement;
function renderDigitizeTargets(): void {
  const prev = digitizer.getTargetId();
  dzTarget.innerHTML =
    '<option value="">New layer…</option>' +
    store.layers.map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('');
  if (prev && store.layer(prev)) dzTarget.value = prev;
}
dzTarget.addEventListener('change', () => digitizer.setTarget(dzTarget.value || null));


/* ------------------------------------------------------------------ */
/* New project                                                         */
/* ------------------------------------------------------------------ */

document.getElementById('new-project')!.addEventListener('click', async () => {
  const hasWork = store.layers.length > 0 || store.elements.length > 0;
  if (hasWork && !confirm(
    'Start a new project?\n\nEvery layer and layout element is removed and the saved session is cleared. ' +
    'Save a project file first if you want to keep this one.')) return;

  remember();
  digitizer.stop();
  setDrawButton(null);
  eraseMode = false;

  await clearSession();
  store.layers = [];
  store.elements = [];
  store.selectedLayerId = null;
  store.selectedElementId = null;
  store.page = { size: 'A4', orientation: 'landscape' };
  history.clear();

  (document.getElementById('page-size') as HTMLSelectElement).value = 'A4';
  (document.getElementById('page-orientation') as HTMLSelectElement).value = 'landscape';
  composer.setPage('A4', 'landscape');

  store.emit();
  mapView.render();
  composer.render();
  showStats('New project', [
    ['1. Find a place', 'Search any city'],
    ['2. Download', 'Hospitals, roads, more'],
    ['3. Analyse', 'Toolbox in the Analysis tab'],
  ]);
  toast('New project. Ctrl+Z still brings the last one back.', 'ok', 6000);
});

/* ------------------------------------------------------------------ */
/* Erasing features                                                    */
/* ------------------------------------------------------------------ */

let eraseMode = false;
const eraseBtn = document.getElementById('dz-erase')!;

function setEraseMode(on: boolean): void {
  eraseMode = on;
  eraseBtn.classList.toggle('on', on);
  document.getElementById('map')!.classList.toggle('erasing', on);
  if (on) {
    digitizer.stop();
    document.querySelectorAll<HTMLElement>('.dz-btn[data-draw]').forEach((b) => b.classList.remove('on'));
    document.getElementById('dz-edit')!.classList.remove('on');
    toast('Click any feature on the map to delete it. Ctrl+Z undoes. Press Esc or Done to stop.', 'warn', 7000);
  }
}

eraseBtn.addEventListener('click', () => setEraseMode(!eraseMode));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && eraseMode) setEraseMode(false);
});

mapView.onFeatureClick = (layer, feature) => {
  if (!eraseMode) return false;

  const index = layer.data.features.indexOf(feature);
  if (index < 0) return false;

  remember();
  layer.data.features.splice(index, 1);
  store.refreshKind(layer.id);

  // A layer emptied by erasing has nothing left to show or analyse.
  if (!layer.data.features.length) {
    store.removeLayer(layer.id);
    toast(`Last feature erased — “${layer.name}” removed.`, 'warn');
  } else {
    const label = String((feature.properties as Record<string, unknown>)?.name ?? feature.geometry?.type ?? 'Feature');
    toast(`Erased ${label}. ${layer.data.features.length} left in “${layer.name}”.`);
  }

  store.emit();
  mapView.render();
  composer.refreshFrames();
  return true;
};

/* ------------------------------------------------------------------ */
/* Export (map mode)                                                   */
/* ------------------------------------------------------------------ */

document.getElementById('export-geojson')!.addEventListener('click', () => {
  const layer = pick('export-layer');
  if (!layer) { toast('No layer selected.', 'warn'); return; }
  exportGeoJSON(layer.data, layer.name);
});
document.getElementById('export-csv')!.addEventListener('click', () => {
  const layer = pick('export-layer');
  if (!layer) { toast('No layer selected.', 'warn'); return; }
  exportCSV(layer.data, layer.name);
});

/* ------------------------------------------------------------------ */
/* Layout mode                                                         */
/* ------------------------------------------------------------------ */

document.querySelectorAll<HTMLButtonElement>('.el-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    composer.add(btn.dataset.add as ElementKind);
    renderElementList();
  });
});

document.querySelectorAll<HTMLButtonElement>('[data-layout-cmd]').forEach((btn) => {
  btn.addEventListener('click', () => composer.command(btn.dataset.layoutCmd!));
});

document.getElementById('sync-view')!.addEventListener('click', () => {
  composer.syncFramesToView();
  toast('Map frames moved to the current map view.');
});

(document.getElementById('page-size') as HTMLSelectElement).addEventListener('change', updatePage);
(document.getElementById('page-orientation') as HTMLSelectElement).addEventListener('change', updatePage);

function updatePage(): void {
  const size = (document.getElementById('page-size') as HTMLSelectElement).value as PageSize;
  const orientation = (document.getElementById('page-orientation') as HTMLSelectElement).value as Orientation;
  composer.setPage(size, orientation);
  setTimeout(() => { composer.fitPage(); composer.invalidateFrames(); }, 50);
}

(document.getElementById('show-guides') as HTMLInputElement).addEventListener('change', (e) => {
  composer.toggleGuides((e.target as HTMLInputElement).checked);
});

function renderElementList(): void {
  const host = document.getElementById('element-list')!;
  if (!store.elements.length) {
    host.innerHTML = '<li class="note" style="padding:4px 2px;">No elements yet — add one above.</li>';
    return;
  }
  host.innerHTML = [...store.elements].sort((a, b) => b.z - a.z).map((el) => {
    const label = String((el.props.text ?? el.props.title ?? '') || el.kind);
    return `<li class="layer-item${store.selectedElementId === el.id ? ' selected' : ''}" data-id="${el.id}">
      <span class="layer-swatch" style="background:var(--accent)"></span>
      <span class="layer-name">${escapeHtml(label.slice(0, 34))}</span>
      <span class="layer-count">${el.kind}</span>
      <button class="layer-del" data-act="del">&times;</button>
    </li>`;
  }).join('');

  host.querySelectorAll<HTMLElement>('.layer-item').forEach((node) => {
    node.addEventListener('click', (e) => {
      const id = node.dataset.id!;
      if ((e.target as HTMLElement).dataset.act === 'del') { store.removeElement(id); composer.render(); return; }
      store.selectedElementId = id;
      store.emit();
      composer.render();
    });
  });
}

const TITLE_FIELDS: Array<[string, ElementKind]> = [
  ['layout-title', 'title'],
  ['layout-subtitle', 'subtitle'],
  ['layout-credits', 'credits'],
];

for (const [inputId, kind] of TITLE_FIELDS) {
  const input = document.getElementById(inputId) as HTMLInputElement | null;
  input?.addEventListener('input', () => {
    composer.setTextFor(kind, input.value);
    renderElementList();
  });
}

/** Keep the sidebar fields in step with what is on the page. */
function syncTitleFields(): void {
  for (const [inputId, kind] of TITLE_FIELDS) {
    const input = document.getElementById(inputId) as HTMLInputElement | null;
    if (input && document.activeElement !== input) input.value = composer.textFor(kind);
  }
}

function seedDefaultLayout(): void {
  composer.add('neatline');
  composer.add('map');
  composer.add('title');
  composer.add('subtitle');
  composer.add('legend');
  composer.add('scalebar');
  composer.add('north');
  composer.add('credits');
  store.selectedElementId = null;
  composer.render();
  renderElementList();
  syncTitleFields();
}

document.getElementById('export-png')!.addEventListener('click', () => {
  const dpi = Number((document.getElementById('export-dpi') as HTMLSelectElement).value);
  void run('Rendering PNG…', () => { void composer.exportImage(dpi, 'png'); });
});
document.getElementById('export-pdf')!.addEventListener('click', () => {
  const dpi = Number((document.getElementById('export-dpi') as HTMLSelectElement).value);
  void run('Rendering PDF…', () => { void composer.exportImage(dpi, 'pdf'); });
});
document.getElementById('export-svg')!.addEventListener('click', () => {
  void run('Rendering SVG…', () => { void composer.exportSVG(); });
});

/* ------------------------------------------------------------------ */
/* Project save / open                                                 */
/* ------------------------------------------------------------------ */

document.getElementById('save-project')!.addEventListener('click', () => { void saveProject(); });

function saveProject(): void {
  const centre = mapView.map.getCenter();
  const project = {
    version: 1,
    layers: store.layers,
    elements: store.elements,
    page: store.page,
    view: {
      center: [centre.lat, centre.lng],
      zoom: mapView.map.getZoom(),
      basemap: (document.getElementById('basemap-select') as HTMLSelectElement).value,
    },
  };
  const blob = new Blob([JSON.stringify(project)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'project.healthgis';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast('Project saved.');
}

const projectInput = document.getElementById('project-input') as HTMLInputElement;
document.getElementById('load-project')!.addEventListener('click', () => projectInput.click());
projectInput.addEventListener('change', async () => {
  const file = projectInput.files?.[0];
  if (!file) return;
  try {
    const p = JSON.parse(await file.text());
    store.layers = p.layers ?? [];
    store.elements = p.elements ?? [];
    store.page = p.page ?? store.page;
    store.selectedLayerId = store.layers[0]?.id ?? null;
    store.selectedElementId = null;
    (document.getElementById('page-size') as HTMLSelectElement).value = store.page.size;
    (document.getElementById('page-orientation') as HTMLSelectElement).value = store.page.orientation;
    composer.setPage(store.page.size, store.page.orientation);
    if (p.view) {
      mapView.map.setView(p.view.center, p.view.zoom);
      const key = resolveBasemapKey(p.view.basemap);
      mapView.setBasemap(key);
      (document.getElementById('basemap-select') as HTMLSelectElement).value = key;
    }
    store.emit();
    mapView.render();
    composer.render();
    toast('Project opened.');
  } catch (err) {
    toast(`Could not open project: ${(err as Error).message}`, 'error');
  } finally {
    projectInput.value = '';
  }
});

/* ------------------------------------------------------------------ */
/* First run                                                           */
/* ------------------------------------------------------------------ */

store.emit();
mapView.render();
mapView.map.setView([30.3753, 69.3451], 5); // Pakistan

void restoreSession().then((restored) => {
  if (restored) {
    showStats('Session restored', [
      ['Layers', String(store.layers.length)],
      ['Undo', 'Ctrl+Z · Ctrl+Shift+Z to redo'],
    ]);
  }
});

// Open on the Data tab: with no layers yet, that is where the work starts.
(document.querySelector('.panel-tabs button[data-panel="data"]') as HTMLButtonElement | null)?.click();

showStats('Getting started', [
  ['1. Find a place', 'Search any city'],
  ['2. Download', 'Hospitals, roads, more'],
  ['3. Analyse', 'Toolbox in the Analysis tab'],
]);
toast('Search a place in the Data tab, download OpenStreetMap data for it, then use the Analysis toolbox.', 'ok', 9000);
