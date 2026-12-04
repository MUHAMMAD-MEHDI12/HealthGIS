import type { FeatureCollection } from 'geojson';
import { TOOLS, TOOL_GROUPS, type Param, type Tool, type ToolContext, type ToolOutput } from '../analysis/toolbox';
import { store } from '../state';
import { escapeHtml } from '../map/mapView';
import { busyMessage, fieldsOf, numericFieldsOf } from '../util';

export interface ToolboxHooks {
  onRun(tool: Tool, output: ToolOutput): void;
  onError(message: string): void;
  setBusy(on: boolean, message?: string): void;
  /** Bounding box the inputs should be trimmed to, or null for no trimming. */
  extent?(): [number, number, number, number] | null;
}

let activeHooks: ToolboxHooks | null = null;

/** Remembered between runs, so re-running a tool keeps your last settings. */
const memory = new Map<string, Record<string, string>>();

export function renderToolbox(host: HTMLElement, hooks: ToolboxHooks): void {
  host.innerHTML = `
    <div class="panel-section">
      <h3>Toolbox</h3>
      <input type="text" id="tool-search" class="control" placeholder="Search tools…" />
    </div>
    <div id="tool-list"></div>`;

  activeHooks = hooks;
  const list = host.querySelector<HTMLElement>('#tool-list')!;
  const search = host.querySelector<HTMLInputElement>('#tool-search')!;

  const draw = (filter: string): void => {
    const q = filter.trim().toLowerCase();
    const groups = TOOL_GROUPS.map((group) => {
      const tools = TOOLS.filter((t) =>
        t.group === group &&
        (!q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q) || t.group.toLowerCase().includes(q)));
      if (!tools.length) return '';
      return `
        <div class="panel-section">
          <h3>${escapeHtml(group)}</h3>
          <ul class="layer-list">
            ${tools.map((t) => `
              <li class="layer-item tool-item" data-id="${t.id}" title="${escapeHtml(t.description)}">
                <span class="layer-swatch" style="background:var(--accent)"></span>
                <span class="layer-name">${escapeHtml(t.name)}</span>
              </li>`).join('')}
          </ul>
        </div>`;
    }).join('');
    list.innerHTML = groups || '<div class="panel-section"><p class="note">No tool matches that search.</p></div>';

    list.querySelectorAll<HTMLElement>('.tool-item').forEach((node) => {
      node.addEventListener('click', () => {
        const tool = TOOLS.find((t) => t.id === node.dataset.id);
        if (tool) openToolDialog(tool, hooks);
      });
    });
  };

  search.addEventListener('input', () => draw(search.value));
  draw('');
}

/* ------------------------------------------------------------------ */
/* Parameter dialog                                                    */
/* ------------------------------------------------------------------ */

function openToolDialog(tool: Tool, hooks: ToolboxHooks): void {
  const host = document.getElementById('modal-host')!;
  const saved = memory.get(tool.id) ?? {};

  host.innerHTML = `
    <div class="modal tool-modal">
      <div class="modal-head">
        <h2>${escapeHtml(tool.name)}</h2>
        <button class="modal-close">&times;</button>
      </div>
      <div class="modal-body">
        <p class="note">${escapeHtml(tool.description)}</p>
        <form id="tool-form">${tool.params.map((p) => paramHtml(p, saved)).join('')}</form>
        <div class="tool-actions">
          <button class="btn" id="tool-cancel">Cancel</button>
          <button class="btn primary" id="tool-run">Run</button>
        </div>
      </div>
    </div>`;
  host.classList.remove('hidden');

  const form = host.querySelector<HTMLFormElement>('#tool-form')!;
  const close = () => host.classList.add('hidden');

  host.querySelector('.modal-close')!.addEventListener('click', close);
  host.querySelector('#tool-cancel')!.addEventListener('click', close);
  host.addEventListener('click', (e) => { if (e.target === host) close(); }, { once: true });

  // Field dropdowns depend on which layer is selected above them.
  const refreshFields = (): void => {
    for (const p of tool.params) {
      if (p.type !== 'field') continue;
      const sel = form.querySelector<HTMLSelectElement>(`[name="${p.key}"]`);
      const source = form.querySelector<HTMLSelectElement>(`[name="${p.from}"]`);
      if (!sel || !source) continue;
      const layer = store.layer(source.value);
      const prev = sel.value;
      const fields = layer ? (p.numeric ? numericFieldsOf(layer.data) : fieldsOf(layer.data)) : [];
      sel.innerHTML =
        (p.optional ? '<option value="">— none —</option>' : '') +
        fields.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('');
      if (fields.includes(prev)) sel.value = prev;
      else if (saved[p.key] && fields.includes(saved[p.key])) sel.value = saved[p.key];
    }
  };
  form.querySelectorAll('select').forEach((s) => s.addEventListener('change', refreshFields));
  refreshFields();

  host.querySelector('#tool-run')!.addEventListener('click', async () => {
    const values: Record<string, string> = {};
    for (const p of tool.params) {
      const el = form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${p.key}"]`);
      if (!el) continue;
      values[p.key] = el instanceof HTMLInputElement && el.type === 'checkbox'
        ? String(el.checked)
        : el.value;
    }

    // Required inputs must actually resolve to something.
    for (const p of tool.params) {
      const optional = 'optional' in p && p.optional;
      if ((p.type === 'layer' || p.type === 'field') && !optional && !values[p.key]) {
        hooks.onError(`${p.label} is required.`);
        return;
      }
    }

    memory.set(tool.id, values);
    close();

    hooks.setBusy(true, `${tool.name}…`);
    await new Promise((r) => requestAnimationFrame(() => r(null)));

    try {
      const ctx = makeContext(values, busyMessage);
      const output = await tool.run(ctx);
      hooks.onRun(tool, output);
    } catch (err) {
      const message = (err as Error).message;
      if (message !== 'Cancelled.') hooks.onError(message);
    } finally {
      hooks.setBusy(false);
    }
  });
}

function paramHtml(p: Param, saved: Record<string, string>): string {
  const hint = 'hint' in p && p.hint ? `<small class="param-hint">${escapeHtml(p.hint)}</small>` : '';

  switch (p.type) {
    case 'layer': {
      const options = store.layers.filter((l) => p.kinds.includes(l.kind) || l.kind === 'mixed');
      const body = options.length
        ? (p.optional ? '<option value="">— none —</option>' : '') +
          options.map((l) => `<option value="${l.id}"${saved[p.key] === l.id ? ' selected' : ''}>${escapeHtml(l.name)}</option>`).join('')
        : `<option value="">— no ${p.kinds.join('/')} layer loaded —</option>`;
      return `<label>${escapeHtml(p.label)}<select class="control" name="${p.key}">${body}</select>${hint}</label>`;
    }
    case 'field':
      return `<label>${escapeHtml(p.label)}<select class="control" name="${p.key}"></select>${hint}</label>`;
    case 'number':
      return `<label>${escapeHtml(p.label)}<input class="control" type="number" name="${p.key}"
        value="${saved[p.key] ?? p.default}" ${p.min !== undefined ? `min="${p.min}"` : ''}
        ${p.max !== undefined ? `max="${p.max}"` : ''} step="${p.step ?? 1}" />${hint}</label>`;
    case 'text':
      return `<label>${escapeHtml(p.label)}<input class="control" type="text" name="${p.key}"
        value="${escapeHtml(saved[p.key] ?? p.default)}" />${hint}</label>`;
    case 'select':
      return `<label>${escapeHtml(p.label)}<select class="control" name="${p.key}">
        ${p.options.map(([v, l]) => `<option value="${v}"${(saved[p.key] ?? p.default) === v ? ' selected' : ''}>${escapeHtml(l)}</option>`).join('')}
      </select>${hint}</label>`;
    case 'boolean':
      return `<label class="check-row"><input type="checkbox" name="${p.key}"
        ${(saved[p.key] ? saved[p.key] === 'true' : p.default) ? 'checked' : ''} />
        <span>${escapeHtml(p.label)}</span></label>${hint}`;
  }
}

/**
 * Keep only features that touch the box, by bounding box alone.
 *
 * A real geometric clip would be exact and far slower; for trimming inputs
 * before analysis the box test is what matters, and anything it lets through
 * the tool handles anyway.
 */
function trim(data: FeatureCollection, box: [number, number, number, number]): FeatureCollection {
  const [west, south, east, north] = box;
  const features = data.features.filter((f) => {
    if (!f.geometry || !('coordinates' in f.geometry)) return false;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const visit = (c: unknown): void => {
      if (!Array.isArray(c)) return;
      if (typeof c[0] === 'number') {
        const [x, y] = c as number[];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        return;
      }
      for (const part of c) visit(part);
    };
    visit((f.geometry as { coordinates: unknown }).coordinates);
    return maxX >= west && minX <= east && maxY >= south && minY <= north;
  });
  return { type: 'FeatureCollection', features } as FeatureCollection;
}

function makeContext(values: Record<string, string>, progress: (m: string) => void): ToolContext {
  const box = activeHooks?.extent?.() ?? null;
  const layerOf = (key: string): FeatureCollection | null => {
    const data = store.layer(values[key])?.data;
    if (!data) return null;
    if (!box) return data;
    const trimmed = trim(data, box);
    return trimmed.features.length ? trimmed : data;
  };
  return {
    layer(key) {
      const l = layerOf(key);
      if (!l) throw new Error(`No layer chosen for “${key}”.`);
      return l;
    },
    maybeLayer: (key) => layerOf(key),
    layerName: (key) => store.layer(values[key])?.name ?? key,
    num: (key) => Number(values[key]),
    str: (key) => values[key] ?? '',
    bool: (key) => values[key] === 'true',
    field: (key) => (values[key] ? values[key] : null),
    progress,
  };
}
