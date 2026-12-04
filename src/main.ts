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
import {
  coverageGap, kernelDensity, lineLengthKm, multiRingBuffer,
  nearestFacility, proximityCount, serviceArea, zonalCount,
} from './analysis/tools';
import type { ElementKind, Layer, Orientation, PageSize } from './types';
import {
  RAMPS, busy, fieldsOf, fmt, metresLabel, nextFrame,
  numericFieldsOf, parseNumberList, toast,
} from './util';

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

const mapView = new MapView(document.getElementById('map')!);
const composer = new LayoutComposer(document.getElementById('page')!);
let probeActive = false;

store.subscribe(() => {
  renderLayerList();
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

function renderLayerList(): void {
  const host = document.getElementById('layer-list')!;
  if (!store.layers.length) {
    host.innerHTML = '<li class="note" style="padding:4px 2px;">No layers yet — add data or load the demo set.</li>';
    return;
  }

  host.innerHTML = store.layers.map((l) => `
    <li class="layer-item${store.selectedLayerId === l.id ? ' selected' : ''}" data-id="${l.id}" draggable="true">
      <span class="layer-vis" data-act="vis">${l.visible ? '&#9679;' : '&#9675;'}</span>
      <span class="layer-swatch" style="background:${l.style.fillColor}"></span>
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
      if (act === 'del') { store.removeLayer(id); mapView.render(); return; }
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
      if (from && from !== id) { store.moveLayer(from, id); mapView.render(); }
    });
  });
}

/* ------------------------------------------------------------------ */
/* Layer dropdowns                                                     */
/* ------------------------------------------------------------------ */

const SELECTS: Array<{ id: string; kinds: Layer['kind'][]; allowNone?: boolean }> = [
  { id: 'sa-facilities', kinds: ['point'] },
  { id: 'sa-roads', kinds: ['line'] },
  { id: 'buf-layer', kinds: ['point', 'line', 'polygon'] },
  { id: 'gap-facilities', kinds: ['point'] },
  { id: 'gap-area', kinds: ['polygon'], allowNone: true },
  { id: 'prox-a', kinds: ['point', 'polygon'] },
  { id: 'prox-b', kinds: ['point'] },
  { id: 'sj-zones', kinds: ['polygon'] },
  { id: 'sj-points', kinds: ['point'] },
  { id: 'kde-layer', kinds: ['point'] },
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
  for (const d of demoLayers().reverse()) {
    store.addLayer(d.name, d.data, undefined, { style: d.style as never, visible: d.visible });
  }
  mapView.render();
  const first = store.layers.find((l) => l.name.startsWith('Study area'));
  if (first) mapView.zoomTo(first);
  toast('Demo data loaded. Coordinates are approximate — replace before publishing.', 'warn', 7000);
});

document.getElementById('clear-all')!.addEventListener('click', () => {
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

function currentBBox(): BBox {
  const b = mapView.map.getBounds();
  return { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() };
}

function updateAreaBadge(): void {
  const el = document.getElementById('osm-area');
  if (!el) return;
  const km2 = bboxAreaKm2(currentBBox());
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
    busy(false);
  }
}

document.getElementById('place-go')!.addEventListener('click', () => void doPlaceSearch());
placeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') void doPlaceSearch(); });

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
      busy(true, `Downloading ${preset.label.toLowerCase()}…`);
      await nextFrame();
      try {
        const raw = await fetchOsm(preset, bbox, {
          onProgress: (m) => busy(true, `${preset.label}: ${m}`),
        });
        const data = tidyProperties(raw, { source: 'OpenStreetMap contributors (ODbL)' });
        if (!data.features.length) { toast(`No ${preset.label.toLowerCase()} found in this view.`, 'warn'); continue; }
        const layer = store.addLayer(preset.label, data, 'osm', { style: styleForPreset(preset) as never });
        added++;
        toast(`${layer.name}: ${data.features.length} features.`);
        mapView.render();
      } catch (err) {
        toast(`${preset.label}: ${(err as Error).message}`, 'error', 8000);
      }
    }
  } finally {
    busy(false);
  }
  if (added) {
    store.emit();
    mapView.render();
  }
});

/** Sensible cartography per OSM layer type, so downloads land looking right. */
function styleForPreset(p: OsmPreset): Record<string, unknown> {
  switch (p.id) {
    case 'hospitals':   return { color: '#ffffff', fillColor: '#2f6b1f', weight: 1.6, radius: 5, fillOpacity: 1 };
    case 'clinics':     return { color: '#ffffff', fillColor: '#1d7fa8', weight: 1.3, radius: 4, fillOpacity: 1 };
    case 'pharmacies':  return { color: '#ffffff', fillColor: '#7c3aed', weight: 1.2, radius: 3.4, fillOpacity: 1 };
    case 'schools':     return { color: '#ffffff', fillColor: '#b45309', weight: 1.2, radius: 3.6, fillOpacity: 1 };
    case 'fastfood':    return { color: '#ffffff', fillColor: '#d97706', weight: 1.2, radius: 3.4, fillOpacity: 1 };
    case 'restaurants': return { color: '#ffffff', fillColor: '#be123c', weight: 1.2, radius: 3.2, fillOpacity: 1 };
    case 'roads_drive':
    case 'roads_walk':  return { color: '#8c959d', weight: 1.1, opacity: 0.85, fillOpacity: 0 };
    case 'buildings':   return { color: '#b9b2a6', fillColor: '#d9d2c6', weight: 0.3, fillOpacity: 0.7 };
    case 'landuse_residential': return { color: '#c7bfae', fillColor: '#efe9dc', weight: 0.6, fillOpacity: 0.6 };
    case 'admin':       return { color: '#5b666f', weight: 1.6, fillOpacity: 0, dashArray: '6 4' };
    case 'water':       return { color: '#7fb4d6', fillColor: '#bcdcf0', weight: 0.8, fillOpacity: 0.8 };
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

/* ------------------------------------------------------------------ */
/* Analysis handlers                                                   */
/* ------------------------------------------------------------------ */

async function run(label: string, fn: () => void): Promise<void> {
  busy(true, label);
  await nextFrame();
  try { fn(); }
  catch (err) { toast((err as Error).message, 'error', 7000); }
  finally { busy(false); }
}

document.getElementById('run-service-area')!.addEventListener('click', () => {
  const facilities = pick('sa-facilities');
  const roads = pick('sa-roads');
  if (!facilities || !roads) { toast('Pick both a facility layer and a road layer.', 'warn'); return; }

  const breaks = parseNumberList((document.getElementById('sa-breaks') as HTMLInputElement).value);
  if (!breaks.length) { toast('Enter at least one break, e.g. 5, 10, 15.', 'warn'); return; }
  const mode = (document.getElementById('sa-mode') as HTMLSelectElement).value as 'drive' | 'walk';
  const smoothing = Number((document.getElementById('sa-smoothing') as HTMLInputElement).value) || 300;

  void run('Building network and routing…', () => {
    const res = serviceArea(facilities.data, roads.data, breaks, mode, smoothing);
    if (!res.bands.features.length) throw new Error('No service area could be built — the network may be too sparse.');

    const layer = store.addLayer(`${mode === 'drive' ? 'Drive' : 'Walk'} time — ${facilities.name}`, res.bands, 'serviceArea');
    layer.style.classField = 'band_index';
    layer.style.classRamp = 'gyr';
    layer.style.fillOpacity = 0.72;
    layer.style.weight = 0.9;
    layer.style.labelField = null;

    // Service areas belong beneath the facilities they were measured from.
    store.layers = store.layers.filter((l) => l.id !== layer.id);
    const facilityIndex = store.layers.findIndex((l) => l.id === facilities.id);
    store.layers.splice(facilityIndex < 0 ? store.layers.length : facilityIndex + 1, 0, layer);

    // Make the facility points read as reference markers over the bands.
    facilities.style.color = '#ffffff';
    facilities.style.fillColor = '#2f6b1f';
    facilities.style.weight = 1.6;
    facilities.style.radius = 4.5;
    facilities.style.fillOpacity = 1;
    // Auto-labelling only helps when there are few enough points to read.
    if (!facilities.style.labelField && facilities.data.features.length <= 12) {
      const nameField = fieldsOf(facilities.data).find((f) => /^(name|facility|title|label)$/i.test(f));
      if (nameField) facilities.style.labelField = nameField;
    }

    store.emit();
    mapView.render();
    mapView.zoomTo(layer);

    showStats('Service area', [
      ['Mode', mode === 'drive' ? 'Driving' : 'Walking'],
      ['Breaks', `${breaks.join(', ')} min`],
      ['Facilities routed', String(facilities.data.features.length - res.unreachedFacilities)],
      ['Not on network', String(res.unreachedFacilities)],
      ['Network nodes', res.totalNodes.toLocaleString()],
      ['Nodes reached', `${res.reachedNodes.toLocaleString()} (${fmt((res.reachedNodes / res.totalNodes) * 100)}%)`],
      ['Road length', `${fmt(lineLengthKm(roads.data))} km`],
    ]);
    toast(`Service areas built for ${breaks.length} time band(s).`);
  });
});

document.getElementById('run-buffer')!.addEventListener('click', () => {
  const layer = pick('buf-layer');
  if (!layer) { toast('Pick a layer to buffer.', 'warn'); return; }
  const radii = parseNumberList((document.getElementById('buf-radii') as HTMLInputElement).value);
  if (!radii.length) { toast('Enter at least one radius in metres.', 'warn'); return; }
  const dissolve = (document.getElementById('buf-dissolve') as HTMLInputElement).checked;

  void run('Buffering…', () => {
    const out = multiRingBuffer(layer.data, radii, dissolve);
    const added = store.addLayer(`Buffer — ${layer.name}`, out, 'buffer');
    added.style.classField = 'radius_m';
    added.style.classRamp = 'blues';
    added.style.fillOpacity = 0.3;
    mapView.render();
    showStats('Buffer', [
      ['Source', layer.name],
      ['Radii', radii.map((r) => metresLabel(r)).join(', ')],
      ['Rings produced', String(out.features.length)],
      ['Dissolved', dissolve ? 'Yes' : 'No'],
    ]);
  });
});

document.getElementById('run-gap')!.addEventListener('click', () => {
  const facilities = pick('gap-facilities');
  if (!facilities) { toast('Pick a facility layer.', 'warn'); return; }
  const area = pick('gap-area');
  const threshold = Number((document.getElementById('gap-threshold') as HTMLInputElement).value);
  const cell = Number((document.getElementById('gap-cell') as HTMLInputElement).value);

  void run('Building coverage grid…', () => {
    const res = coverageGap(facilities.data, area?.data ?? null, threshold, cell);
    const added = store.addLayer(`Coverage gap — ${metresLabel(threshold)}`, res.grid, 'coverageGap');
    added.style.classField = 'gap';
    added.style.classRamp = 'heat';
    added.style.fillOpacity = 0.55;
    added.style.weight = 0;
    mapView.render();
    showStats('Coverage gap', [
      ['Threshold', metresLabel(threshold)],
      ['Cell size', metresLabel(cell)],
      ['Cells analysed', res.totalCells.toLocaleString()],
      ['Cells in gap', res.gapCells.toLocaleString()],
      ['Area covered', `${fmt(res.coveredPct)}%`],
      ['Gap area', `${fmt(res.gapAreaKm2)} km²`],
    ]);
  });
});

document.getElementById('run-proximity')!.addEventListener('click', () => {
  const a = pick('prox-a');
  const b = pick('prox-b');
  if (!a || !b) { toast('Pick both layers.', 'warn'); return; }
  const radius = Number((document.getElementById('prox-radius') as HTMLInputElement).value);

  void run('Counting neighbours…', () => {
    const res = proximityCount(a.data, b.data, radius);
    const added = store.addLayer(`${a.name} — ${b.name} within ${metresLabel(radius)}`, res.result, 'proximity');
    added.style.classField = 'count_within';
    added.style.classRamp = 'spectral';
    added.style.labelField = 'count_within';
    mapView.render();
    showStats('Proximity count', [
      ['Targets', `${a.data.features.length} (${a.name})`],
      ['Counted', `${b.data.features.length} (${b.name})`],
      ['Radius', metresLabel(radius)],
      ['Targets with ≥1', `${res.withAny} (${fmt((res.withAny / a.data.features.length) * 100)}%)`],
      ['Mean per target', fmt(res.mean, 2)],
    ]);
  });
});

document.getElementById('run-spatial-join')!.addEventListener('click', () => {
  const zones = pick('sj-zones');
  const points = pick('sj-points');
  if (!zones || !points) { toast('Pick a zone layer and a point layer.', 'warn'); return; }

  void run('Joining…', () => {
    const res = zonalCount(zones.data, points.data);
    const added = store.addLayer(`${zones.name} — count of ${points.name}`, res.result, 'zonalCount');
    added.style.classField = 'point_count';
    added.style.classRamp = 'viridis';
    added.style.fillOpacity = 0.6;
    added.style.labelField = 'point_count';
    mapView.render();
    showStats('Zonal count', [
      ['Zones', String(res.result.features.length)],
      ['Points', String(res.total)],
      ['Outside every zone', String(res.unassigned)],
    ]);
  });
});

document.getElementById('run-kde')!.addEventListener('click', () => {
  const layer = pick('kde-layer');
  if (!layer) { toast('Pick a point layer.', 'warn'); return; }
  const bw = Number((document.getElementById('kde-bandwidth') as HTMLInputElement).value);

  void run('Computing kernel density…', () => {
    const res = kernelDensity(layer.data, bw);
    const added = store.addLayer(`Density — ${layer.name}`, res.grid, 'kde');
    added.style.classField = 'intensity';
    added.style.classRamp = 'heat';
    added.style.fillOpacity = 0.6;
    added.style.weight = 0;
    mapView.render();
    showStats('Kernel density', [
      ['Points', String(layer.data.features.length)],
      ['Bandwidth', metresLabel(bw)],
      ['Cells', res.grid.features.length.toLocaleString()],
      ['Peak density', fmt(res.max, 2)],
    ]);
  });
});

const probeBtn = document.getElementById('toggle-probe')!;
probeBtn.addEventListener('click', () => {
  probeActive = !probeActive;
  probeBtn.textContent = probeActive ? 'Disable map probe' : 'Enable map probe';
  probeBtn.classList.toggle('primary', probeActive);
  document.getElementById('map')!.style.cursor = probeActive ? 'crosshair' : '';
  if (!probeActive) { mapView.clearProbe(); document.getElementById('probe-result')!.classList.add('hidden'); }
  else toast('Click anywhere on the map.');
});

mapView.onMapClick = (latlng: L.LatLng) => {
  if (!probeActive) return;
  const layer = pick('np-layer');
  if (!layer) { toast('Pick a facility layer first.', 'warn'); return; }

  const res = nearestFacility([latlng.lng, latlng.lat], layer.data, layer.style.labelField);
  const box = document.getElementById('probe-result')!;
  if (!res) { box.classList.remove('hidden'); box.innerHTML = 'No facility found.'; return; }

  mapView.showProbe([latlng.lat, latlng.lng], [res.coord[1], res.coord[0]], res.name);
  box.classList.remove('hidden');
  box.innerHTML = `
    <div>Nearest: <b>${escapeHtml(res.name)}</b></div>
    <div>Straight-line distance: <b>${metresLabel(res.distance)}</b></div>
    <div style="color:var(--text-3);margin-top:4px;">Clicked ${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)}</div>`;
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

document.getElementById('save-project')!.addEventListener('click', () => {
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
});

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
mapView.map.setView([20, 10], 3);

// Open on the Data tab: with no layers yet, that is where the work starts.
(document.querySelector('.panel-tabs button[data-panel="data"]') as HTMLButtonElement | null)?.click();

showStats('Getting started', [
  ['1. Find a place', 'Search any city'],
  ['2. Download', 'Hospitals, roads, more'],
  ['3. Analyse', 'Service areas, gaps'],
]);
toast('Search a place, download OpenStreetMap data for it, then analyse. Or load the Lahore sample.', 'ok', 9000);
