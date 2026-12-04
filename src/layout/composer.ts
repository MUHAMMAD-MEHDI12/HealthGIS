import L from 'leaflet';
import type { Feature } from 'geojson';
import html2canvas from 'html2canvas';
import { jsPDF } from 'jspdf';
import { store } from '../state';
import type { ElementKind, LayoutElement, Orientation, PageSize } from '../types';
import {
  BASEMAPS, DEFAULT_BASEMAP, classifierFor, darken, escapeHtml,
  legendEntriesFor, resolveBasemapKey,
} from '../map/mapView';
import { downloadBlob, fmt, toast } from '../util';

/** Page dimensions in millimetres, portrait. */
const PAGE_MM: Record<PageSize, [number, number]> = {
  A4: [210, 297],
  A3: [297, 420],
  A2: [420, 594],
  Letter: [216, 279],
  Poster: [600, 900],
};

const MM_PER_PX = 0.2646; // 96 dpi screen reference
const GRID_MM = 5;

export class LayoutComposer {
  /** Where the Map tab is looking, so a new frame opens on the same place. */
  viewProvider: (() => { lat: number; lng: number; zoom: number }) | null = null;
  private page: HTMLElement;
  private zoom = 1;
  private frames = new Map<string, L.Map>();
  private dragState: {
    id: string; mode: 'move' | 'nw' | 'ne' | 'sw' | 'se';
    startX: number; startY: number;
    orig: { x: number; y: number; w: number; h: number };
  } | null = null;

  setViewProvider(fn: () => { lat: number; lng: number; zoom: number }): void {
    this.viewProvider = fn;
  }

  constructor(pageEl: HTMLElement) {
    this.page = pageEl;
    this.bindGlobalEvents();
    this.applyPageSize();
  }

  /* ---------------- page ---------------- */

  pageSizeMm(): [number, number] {
    const [w, h] = PAGE_MM[store.page.size];
    return store.page.orientation === 'landscape' ? [h, w] : [w, h];
  }

  setPage(size: PageSize, orientation: Orientation): void {
    store.page = { size, orientation };
    this.applyPageSize();
    this.render();
  }

  private applyPageSize(): void {
    const [wmm, hmm] = this.pageSizeMm();
    this.page.style.width = `${wmm / MM_PER_PX}px`;
    this.page.style.height = `${hmm / MM_PER_PX}px`;
    this.page.style.transform = `scale(${this.zoom})`;
  }

  setZoom(z: number): void {
    this.zoom = Math.max(0.15, Math.min(3, z));
    this.page.style.transition = 'transform 0.12s ease-out';
    this.page.style.transform = `scale(${this.zoom})`;
    const label = document.getElementById('layout-zoom');
    if (label) label.textContent = `${Math.round(this.zoom * 100)}%`;
  }

  getZoom(): number { return this.zoom; }

  fitPage(): void {
    const wrap = document.getElementById('layout-scroll');
    if (!wrap) return;
    const [wmm, hmm] = this.pageSizeMm();
    const availW = wrap.clientWidth - 80;
    const availH = wrap.clientHeight - 80;
    this.setZoom(Math.min(availW / (wmm / MM_PER_PX), availH / (hmm / MM_PER_PX)));
  }

  toggleGuides(on: boolean): void {
    this.page.classList.toggle('guides', on);
  }

  /* ---------------- elements ---------------- */

  add(kind: ElementKind): LayoutElement {
    const [pw, ph] = this.pageSizeMm();
    const defaults = defaultsFor(kind, pw, ph);

    // A frame that opens on a hard-coded city when the data is elsewhere is
    // just a blank map, so start where the user is actually looking.
    const view = this.viewProvider?.();
    if (view && (kind === 'map' || kind === 'inset')) {
      defaults.props.lat = view.lat;
      defaults.props.lng = view.lng;
      defaults.props.zoom = kind === 'inset' ? Math.max(4, view.zoom - 5) : view.zoom;
    }

    const el = store.addElement({
      kind,
      x: defaults.x, y: defaults.y, w: defaults.w, h: defaults.h,
      props: defaults.props,
    });
    this.render();
    return el;
  }

  render(): void {
    // tear down map frames whose element is gone
    for (const [id, map] of this.frames) {
      if (!store.elements.some((e) => e.id === id)) { map.remove(); this.frames.delete(id); }
    }
    this.page.querySelectorAll('.el').forEach((n) => {
      const id = (n as HTMLElement).dataset.id;
      if (!store.elements.some((e) => e.id === id)) n.remove();
    });

    for (const el of [...store.elements].sort((a, b) => a.z - b.z)) {
      let node = this.page.querySelector<HTMLElement>(`.el[data-id="${el.id}"]`);
      const isNew = !node;
      if (!node) {
        node = document.createElement('div');
        node.className = 'el';
        node.dataset.id = el.id;
        node.innerHTML =
          '<div class="el-content"></div>' +
          ['nw', 'ne', 'sw', 'se'].map((h) => `<div class="handle ${h}" data-handle="${h}"></div>`).join('');
        this.page.appendChild(node);
      }
      node.style.left = `${el.x / MM_PER_PX}px`;
      node.style.top = `${el.y / MM_PER_PX}px`;
      node.style.width = `${el.w / MM_PER_PX}px`;
      node.style.height = `${el.h / MM_PER_PX}px`;
      node.style.zIndex = String(el.z);
      node.classList.toggle('selected', store.selectedElementId === el.id);

      const content = node.querySelector<HTMLElement>('.el-content')!;
      content.style.cssText = 'position:absolute;inset:0;overflow:hidden;';
      this.paint(el, content, isNew);
    }
  }

  private paint(el: LayoutElement, host: HTMLElement, isNew: boolean): void {
    const p = el.props as Record<string, unknown>;

    if (el.kind === 'map' || el.kind === 'inset') {
      host.style.border = `${p.borderWidth ?? 1}px solid ${p.borderColor ?? '#333333'}`;
      host.style.background = '#fff';
      host.classList.toggle('frame-active', store.selectedElementId === el.id);
      let mount = host.querySelector<HTMLElement>('.frame-map');
      if (!mount) {
        mount = document.createElement('div');
        mount.className = 'frame-map';
        mount.style.cssText = 'position:absolute;inset:0;';
        host.appendChild(mount);
      }
      this.ensureFrameMap(el, mount, isNew);
      return;
    }

    // everything else is static HTML
    host.innerHTML = this.html(el);
  }

  private ensureFrameMap(el: LayoutElement, mount: HTMLElement, isNew: boolean): void {
    let map = this.frames.get(el.id);
    const p = el.props as Record<string, number | string>;

    if (!map) {
      map = L.map(mount, {
        center: [Number(p.lat ?? 31.52), Number(p.lng ?? 74.35)],
        zoom: Number(p.zoom ?? (el.kind === 'inset' ? 8 : 11)),
        zoomControl: false,
        attributionControl: false,
        zoomSnap: 0,          // frames zoom continuously
        zoomDelta: 0.25,
        zoomAnimation: true,
        dragging: true,
        scrollWheelZoom: false, // enabled only while this frame is selected
        doubleClickZoom: true,
        keyboard: false,
      });
      this.frames.set(el.id, map);

      map.on('moveend zoomend', () => {
        const c = map!.getCenter();
        el.props.lat = c.lat;
        el.props.lng = c.lng;
        el.props.zoom = map!.getZoom();
      });
    }

    const key = resolveBasemapKey(String(p.basemap ?? DEFAULT_BASEMAP));
    const existing = (map as unknown as { _hgBasemapKey?: string })._hgBasemapKey;
    if (existing !== key) {
      map.eachLayer((l) => { if (l instanceof L.TileLayer) map!.removeLayer(l); });
      const def = BASEMAPS[key];
      if (def) {
        const opts = {
          subdomains: def.sub ?? 'abc',
          maxZoom: 19,
          maxNativeZoom: def.maxZoom ?? 19,
          crossOrigin: true,
        };
        L.tileLayer(def.url, opts).addTo(map);
        if (def.overlay) L.tileLayer(def.overlay, { ...opts, pane: 'shadowPane' }).addTo(map);
      }
      (map as unknown as { _hgBasemapKey?: string })._hgBasemapKey = key;
    }

    // vector layers from the store
    map.eachLayer((l) => { if (!(l instanceof L.TileLayer)) map!.removeLayer(l); });
    for (const layer of [...store.layers].reverse()) {
      if (!layer.visible) continue;
      const s = layer.style;
      // The same classifier the main map uses, so a printed band carries the
      // colour the screen showed.
      const classed = classifierFor(layer);

      L.geoJSON(layer.data as never, {
        pointToLayer: (feat, latlng) => L.circleMarker(latlng, {
          radius: s.radius, color: s.color, weight: s.weight,
          fillColor: classed ? classed(feat as Feature) : s.fillColor,
          fillOpacity: s.fillOpacity,
        }),
        style: (feat) => {
          const fill = classed && feat ? classed(feat as Feature) : s.fillColor;
          const stroke = classed && layer.kind === 'polygon' ? darken(fill, 0.3) : s.color;
          return {
            color: stroke, weight: s.weight, opacity: s.opacity,
            dashArray: s.dashArray || undefined,
            fillColor: fill,
            fillOpacity: layer.kind === 'line' ? 0 : s.fillOpacity,
            lineJoin: 'round' as const,
            lineCap: 'round' as const,
          };
        },
        interactive: false,
      }).addTo(map);
    }

    // A plain wheel scrolls the page; ctrl+wheel — which is also what a
    // trackpad pinch sends — zooms the frame under the pointer.
    map.scrollWheelZoom.disable();
    if (!(map as unknown as { _hgWheel?: boolean })._hgWheel) {
      (map as unknown as { _hgWheel?: boolean })._hgWheel = true;
      mount.addEventListener('wheel', (ev: WheelEvent) => {
        if (!ev.ctrlKey && !ev.metaKey) return;
        ev.preventDefault();
        ev.stopPropagation();
        const delta = ev.deltaY < 0 ? 1 : -1;
        map!.setZoom(map!.getZoom() + delta, { animate: false });
      }, { passive: false });
    }

    if (isNew) setTimeout(() => map!.invalidateSize(), 60);
    else map.invalidateSize();
  }

  private html(el: LayoutElement): string {
    const p = el.props as Record<string, unknown>;
    const font = `font-family:${p.font ?? 'Helvetica, Arial, sans-serif'};color:${p.color ?? '#111111'};`;

    switch (el.kind) {
      case 'title':
      case 'subtitle':
      case 'text':
      case 'credits': {
        const align = String(p.align ?? (el.kind === 'title' ? 'center' : 'left'));
        const fallbackWeight = el.kind === 'title' ? 700 : el.kind === 'subtitle' ? 500 : 400;
        const weight = p.weight ?? fallbackWeight;
        const justify = align === 'center' ? 'center' : align === 'right' ? 'flex-end' : 'flex-start';
        const deco = p.underline ? 'underline' : 'none';
        const spacing = Number(p.letterSpacing ?? 0);
        return `<div style="${font}width:100%;height:100%;display:flex;align-items:${
          p.valign ?? 'center'};justify-content:${justify};
          padding:2mm;box-sizing:border-box;background:${p.bg ?? 'transparent'};">
          <div style="font-size:${p.size ?? 14}pt;font-weight:${weight};
            font-style:${p.italic ? 'italic' : 'normal'};text-decoration:${deco};
            text-transform:${p.transform ?? 'none'};
            letter-spacing:${spacing}pt;line-height:${p.lineHeight ?? 1.3};
            text-align:${align};white-space:pre-wrap;">${escapeHtml(String(p.text ?? ''))}</div></div>`;
      }

      case 'legend':
        return this.legendHtml(p);

      case 'scalebar':
        return this.scalebarHtml(el);

      case 'north':
        return this.northHtml(p);

      case 'graticule':
        return this.graticuleHtml(p);

      case 'table':
        return this.tableHtml(p);

      case 'rect':
        return `<div style="width:100%;height:100%;background:${p.fill ?? 'rgba(255,255,255,0.85)'};
          border:${p.borderWidth ?? 1}px solid ${p.borderColor ?? '#333'};border-radius:${p.radius ?? 0}px;"></div>`;

      case 'neatline':
        return `<div style="width:100%;height:100%;border:${p.borderWidth ?? 2}px solid ${p.borderColor ?? '#111'};
          outline:${p.outlineWidth ?? 1}px solid ${p.borderColor ?? '#111'};outline-offset:${p.offset ?? 3}px;"></div>`;

      case 'line':
        return `<div style="width:100%;height:100%;display:flex;align-items:center;">
          <div style="width:100%;border-top:${p.weight ?? 2}px ${p.dash ?? 'solid'} ${p.color ?? '#111'};"></div></div>`;

      case 'image':
        return p.src
          ? `<img src="${String(p.src)}" style="width:100%;height:100%;object-fit:${p.fit ?? 'contain'};" />`
          : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;
              border:1.5px dashed #bbb;color:#888;font:12px Helvetica,Arial,sans-serif;">Click to choose an image</div>`;

      default:
        return '';
    }
  }

  private legendHtml(p: Record<string, unknown>): string {
    const rows = store.layers
      .filter((l) => l.visible)
      .map((l) => {
        const s = l.style;
        const entries = legendEntriesFor(l);

        const swatchFor = (color: string, stroke: string): string =>
          l.kind === 'point'
            ? `<span style="display:inline-block;width:11px;height:11px;border-radius:50%;background:${color};border:1px solid ${stroke};flex:0 0 auto;"></span>`
            : l.kind === 'line'
            ? `<span style="display:inline-block;width:18px;height:0;border-top:${Math.max(2, s.weight)}px solid ${color};flex:0 0 auto;"></span>`
            : `<span style="display:inline-block;width:14px;height:11px;background:${color};opacity:${s.fillOpacity};border:1px solid ${stroke};flex:0 0 auto;"></span>`;

        // A classified layer gets its name as a heading and one row per class.
        if (entries.length > 1) {
          return `<div style="margin-bottom:5px;">
            <div style="font-weight:600;margin-bottom:2px;">${escapeHtml(l.name)}</div>
            ${entries.map((e) => `<div style="display:flex;align-items:center;gap:7px;margin:0 0 2px 6px;">
              ${swatchFor(e.color, e.stroke)}<span>${escapeHtml(e.label)}</span></div>`).join('')}
          </div>`;
        }
        return `<div style="display:flex;align-items:center;gap:7px;margin-bottom:3px;">
          ${swatchFor(s.fillColor, s.color)}<span>${escapeHtml(l.name)}</span></div>`;
      })
      .join('');

    return `<div style="font-family:${p.font ?? 'Helvetica, Arial, sans-serif'};font-size:${p.size ?? 8}pt;color:${p.color ?? '#111'};
      background:${p.bg ?? 'rgba(255,255,255,0.92)'};border:${p.borderWidth ?? 1}px solid ${p.borderColor ?? '#555'};
      width:100%;height:100%;padding:3mm;box-sizing:border-box;overflow:hidden;line-height:1.35;">
      <div style="font-weight:700;margin-bottom:5px;font-size:${Number(p.size ?? 8) + 1}pt;">${escapeHtml(String(p.title ?? 'Legend'))}</div>
      ${rows || '<div style="color:#888;">No visible layers</div>'}</div>`;
  }

  private scalebarHtml(el: LayoutElement): string {
    const p = el.props as Record<string, unknown>;
    // Scale is read from the map frame this bar is linked to, when there is one.
    const frameId = String(p.frame ?? '');
    const map = this.frames.get(frameId) ?? [...this.frames.values()][0];
    let metresPerPx = 20;
    if (map) {
      const c = map.getCenter();
      const a = map.latLngToContainerPoint(c);
      metresPerPx = c.distanceTo(map.containerPointToLatLng(L.point(a.x + 100, a.y))) / 100;
    }

    const divisions = Number(p.divisions ?? 4);
    const barWidthPx = el.w / MM_PER_PX;
    const totalMetres = niceRound(metresPerPx * barWidthPx * 0.82);
    const unitDiv = totalMetres / divisions;
    const style = String(p.style ?? 'alternating');

    const segs: string[] = [];
    for (let i = 0; i < divisions; i++) {
      const filled = style === 'alternating' ? i % 2 === 0 : true;
      segs.push(`<div style="flex:1;height:${p.barHeight ?? 4}px;
        background:${filled ? (p.color ?? '#111') : '#fff'};
        border:0.8px solid ${p.color ?? '#111'};box-sizing:border-box;"></div>`);
    }
    const ticks: string[] = [];
    for (let i = 0; i <= divisions; i++) {
      const v = unitDiv * i;
      ticks.push(`<span style="flex:${i === 0 || i === divisions ? '0 0 auto' : '1'};text-align:${i === 0 ? 'left' : 'center'};">${
        totalMetres >= 1000 ? fmt(v / 1000, v % 1000 === 0 ? 0 : 1) : fmt(v, 0)}</span>`);
    }

    return `<div style="font-family:${p.font ?? 'Helvetica, Arial, sans-serif'};font-size:${p.size ?? 7}pt;color:${p.color ?? '#111'};
      width:100%;height:100%;display:flex;flex-direction:column;justify-content:center;gap:2px;">
      <div style="display:flex;width:82%;">${segs.join('')}</div>
      <div style="display:flex;width:82%;justify-content:space-between;">${ticks.join('')}</div>
      <div style="font-size:${Number(p.size ?? 7) - 0.5}pt;">${totalMetres >= 1000 ? 'kilometres' : 'metres'}${
        p.showScale ? ` · 1:${fmt(metresPerPx * 1000 / MM_PER_PX * MM_PER_PX, 0)}` : ''}</div>
    </div>`;
  }

  private northHtml(p: Record<string, unknown>): string {
    const color = String(p.color ?? '#111111');
    const variant = String(p.variant ?? 'arrow');
    const rot = Number(p.rotation ?? 0);

    const shapes: Record<string, string> = {
      arrow: `<path d="M50 6 L68 78 L50 62 L32 78 Z" fill="${color}"/>`,
      split: `<path d="M50 6 L68 78 L50 62 Z" fill="${color}"/><path d="M50 6 L32 78 L50 62 Z" fill="none" stroke="${color}" stroke-width="3"/>`,
      star: `<path d="M50 4 L58 42 L96 50 L58 58 L50 96 L42 58 L4 50 L42 42 Z" fill="${color}"/>`,
      simple: `<path d="M50 10 L50 86 M50 10 L38 30 M50 10 L62 30" stroke="${color}" stroke-width="5" fill="none" stroke-linecap="round"/>`,
      circle: `<circle cx="50" cy="50" r="44" fill="none" stroke="${color}" stroke-width="3"/><path d="M50 14 L62 62 L50 52 L38 62 Z" fill="${color}"/>`,
    };

    return `<div style="width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;
      transform:rotate(${rot}deg);">
      <svg viewBox="0 0 100 100" style="width:${p.showN === false ? '100%' : '72%'};height:auto;">${shapes[variant] ?? shapes.arrow}</svg>
      ${p.showN === false ? '' : `<div style="font-family:${p.font ?? 'Helvetica, Arial, sans-serif'};font-weight:700;
        font-size:${p.size ?? 10}pt;color:${color};line-height:1;margin-top:1px;">N</div>`}
    </div>`;
  }

  private graticuleHtml(p: Record<string, unknown>): string {
    const n = Number(p.divisions ?? 5);
    const color = String(p.color ?? '#999999');
    const lines: string[] = [];
    for (let i = 1; i < n; i++) {
      const pct = (i / n) * 100;
      lines.push(`<div style="position:absolute;left:${pct}%;top:0;bottom:0;border-left:0.7px ${p.dash ?? 'dashed'} ${color};"></div>`);
      lines.push(`<div style="position:absolute;top:${pct}%;left:0;right:0;border-top:0.7px ${p.dash ?? 'dashed'} ${color};"></div>`);
    }
    return `<div style="position:relative;width:100%;height:100%;border:1px solid ${color};">${lines.join('')}</div>`;
  }

  private tableHtml(p: Record<string, unknown>): string {
    const layer = store.layers.find((l) => l.id === String(p.layerId)) ?? store.layers[0];
    const size = Number(p.size ?? 7);
    if (!layer) {
      return `<div style="font:${size}pt Helvetica,Arial,sans-serif;color:#888;padding:3mm;">No layer selected</div>`;
    }
    const maxRows = Number(p.rows ?? 10);
    const fields = Object.keys(layer.data.features[0]?.properties ?? {}).slice(0, Number(p.cols ?? 4));
    const head = fields.map((f) => `<th style="border:0.6px solid #666;padding:2px 5px;background:#eee;text-align:left;">${escapeHtml(f)}</th>`).join('');
    const body = layer.data.features.slice(0, maxRows).map((ft) => {
      const props = (ft.properties ?? {}) as Record<string, unknown>;
      return `<tr>${fields.map((f) => `<td style="border:0.6px solid #666;padding:2px 5px;">${escapeHtml(String(props[f] ?? ''))}</td>`).join('')}</tr>`;
    }).join('');
    return `<div style="font:${size}pt Helvetica,Arial,sans-serif;color:#111;background:#fff;width:100%;height:100%;overflow:hidden;padding:1mm;box-sizing:border-box;">
      <table style="border-collapse:collapse;width:100%;"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  }

  /* ---------------- interaction ---------------- */

  private bindGlobalEvents(): void {
    // Double-click a text element to edit it in place.
    this.page.addEventListener('dblclick', (e) => {
      const node = (e.target as HTMLElement).closest<HTMLElement>('.el');
      if (!node) return;
      const el = store.element(node.dataset.id ?? null);
      if (!el || !['title', 'subtitle', 'text', 'credits'].includes(el.kind)) return;

      const target = node.querySelector<HTMLElement>('.el-content > div > div');
      if (!target) return;
      target.setAttribute('contenteditable', 'true');
      target.focus();
      document.getSelection()?.selectAllChildren(target);

      const finish = () => {
        el.props.text = target.innerText.replace(/\u00a0/g, ' ');
        target.removeAttribute('contenteditable');
        this.render();
        store.emit();
      };
      target.addEventListener('blur', finish, { once: true });
      target.addEventListener('keydown', (ev) => {
        if ((ev as KeyboardEvent).key === 'Escape') { target.blur(); }
      });
      e.stopPropagation();
    });

    this.page.addEventListener('pointerdown', (e) => {
      const target = e.target as HTMLElement;
      const elNode = target.closest<HTMLElement>('.el');
      if (!elNode) {
        store.selectedElementId = null;
        store.emit();
        this.render();
        return;
      }
      const id = elNode.dataset.id!;
      const changed = store.selectedElementId !== id;
      store.selectedElementId = id;
      store.emit();
      // Selection changes what is drawn — the outline, the handles, and which
      // map frame accepts the wheel — so the page has to be repainted here.
      if (changed) this.render();

      const handle = target.dataset.handle as 'nw' | 'ne' | 'sw' | 'se' | undefined;
      const el = store.element(id);
      if (!el) return;

      // A map frame is pannable unless a resize handle was grabbed.
      if (!handle && (el.kind === 'map' || el.kind === 'inset')) return;

      this.dragState = {
        id,
        mode: handle ?? 'move',
        startX: e.clientX,
        startY: e.clientY,
        orig: { x: el.x, y: el.y, w: el.w, h: el.h },
      };
      elNode.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    this.page.addEventListener('pointermove', (e) => {
      const d = this.dragState;
      if (!d) return;
      const el = store.element(d.id);
      if (!el) return;

      const dxMm = ((e.clientX - d.startX) / this.zoom) * MM_PER_PX;
      const dyMm = ((e.clientY - d.startY) / this.zoom) * MM_PER_PX;
      const snap = (document.getElementById('snap-grid') as HTMLInputElement | null)?.checked ?? true;
      const q = (v: number) => (snap ? Math.round(v / GRID_MM) * GRID_MM : Math.round(v * 10) / 10);

      if (d.mode === 'move') {
        el.x = q(d.orig.x + dxMm);
        el.y = q(d.orig.y + dyMm);
      } else {
        const minSize = 8;
        if (d.mode === 'se') { el.w = Math.max(minSize, q(d.orig.w + dxMm)); el.h = Math.max(minSize, q(d.orig.h + dyMm)); }
        if (d.mode === 'sw') { el.x = q(d.orig.x + dxMm); el.w = Math.max(minSize, q(d.orig.w - dxMm)); el.h = Math.max(minSize, q(d.orig.h + dyMm)); }
        if (d.mode === 'ne') { el.y = q(d.orig.y + dyMm); el.w = Math.max(minSize, q(d.orig.w + dxMm)); el.h = Math.max(minSize, q(d.orig.h - dyMm)); }
        if (d.mode === 'nw') {
          el.x = q(d.orig.x + dxMm); el.y = q(d.orig.y + dyMm);
          el.w = Math.max(minSize, q(d.orig.w - dxMm)); el.h = Math.max(minSize, q(d.orig.h - dyMm));
        }
      }
      this.render();
    });

    const stop = () => {
      if (this.dragState) {
        const map = this.frames.get(this.dragState.id);
        setTimeout(() => map?.invalidateSize(), 40);
      }
      this.dragState = null;
    };
    this.page.addEventListener('pointerup', stop);
    this.page.addEventListener('pointercancel', stop);

    document.addEventListener('keydown', (e) => {
      if (!document.getElementById('layout-mode')?.classList.contains('active')) return;
      const el = store.element(store.selectedElementId);
      if (!el) return;
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      const step = e.shiftKey ? 10 : 1;
      if (e.key === 'ArrowLeft') { el.x -= step; e.preventDefault(); }
      else if (e.key === 'ArrowRight') { el.x += step; e.preventDefault(); }
      else if (e.key === 'ArrowUp') { el.y -= step; e.preventDefault(); }
      else if (e.key === 'ArrowDown') { el.y += step; e.preventDefault(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { store.removeElement(el.id); this.render(); return; }
      else return;
      this.render();
    });
  }

  command(cmd: string): void {
    const el = store.element(store.selectedElementId);
    switch (cmd) {
      case 'zoom-in': this.setZoom(this.zoom * 1.12); return;
      case 'zoom-out': this.setZoom(this.zoom / 1.12); return;
      case 'fit': this.fitPage(); return;
    }
    if (!el) { toast('Select an element first.', 'warn'); return; }
    if (cmd === 'front') el.z = Math.max(...store.elements.map((e) => e.z)) + 1;
    if (cmd === 'back') el.z = Math.min(...store.elements.map((e) => e.z)) - 1;
    if (cmd === 'delete') { store.removeElement(el.id); this.render(); return; }
    if (cmd === 'duplicate') {
      store.addElement({ kind: el.kind, x: el.x + 8, y: el.y + 8, w: el.w, h: el.h, props: { ...el.props } });
    }
    this.render();
    store.emit();
  }


  /**
   * Rasterise a map frame by hand.
   *
   * html2canvas cannot reliably reproduce Leaflet's panes: they are positioned
   * with CSS transforms, and both the SVG overlay and the canvas renderer come
   * out missing, which left exports showing the basemap and none of the data.
   * Compositing the tiles and the renderer's canvas directly is exact.
   */
  private async snapshotFrame(el: LayoutElement, scale: number): Promise<string | null> {
    const mount = this.page.querySelector<HTMLElement>(`.el[data-id="${el.id}"] .frame-map`);
    if (!mount) return null;

    const rect = mount.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(rect.width * scale);
    canvas.height = Math.round(rect.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.scale(scale, scale);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, rect.width, rect.height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, rect.width, rect.height);
    ctx.clip();

    // Basemap tiles, each already positioned by Leaflet.
    mount.querySelectorAll<HTMLImageElement>('img.leaflet-tile').forEach((tile) => {
      if (!tile.complete || tile.naturalWidth === 0) return;
      const r = tile.getBoundingClientRect();
      const opacity = Number(getComputedStyle(tile).opacity || '1');
      if (opacity <= 0.01) return;
      ctx.globalAlpha = opacity;
      try { ctx.drawImage(tile, r.left - rect.left, r.top - rect.top, r.width, r.height); }
      catch { /* a tainted tile cannot be drawn; skip it */ }
    });
    ctx.globalAlpha = 1;

    // Vector data drawn by the canvas renderer, where one is in use.
    mount.querySelectorAll<HTMLCanvasElement>('canvas').forEach((layerCanvas) => {
      const r = layerCanvas.getBoundingClientRect();
      try { ctx.drawImage(layerCanvas, r.left - rect.left, r.top - rect.top, r.width, r.height); }
      catch { /* skip */ }
    });

    // Vector data drawn by the SVG renderer, which is Leaflet's default and
    // what these frames use. Serialising the pane and drawing it as an image
    // reproduces it exactly, transform and all.
    for (const svg of Array.from(mount.querySelectorAll('svg'))) {
      const r = svg.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      try {
        const clone = svg.cloneNode(true) as SVGSVGElement;
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('width', String(r.width));
        clone.setAttribute('height', String(r.height));
        const xml = new XMLSerializer().serializeToString(clone);
        const img = await loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml));
        ctx.drawImage(img, r.left - rect.left, r.top - rect.top, r.width, r.height);
      } catch { /* a pane that will not serialise is skipped rather than fatal */ }
    }

    ctx.restore();
    try { return canvas.toDataURL('image/png'); } catch { return null; }
  }

  /** Swap every map frame for a flat image, returning a function that restores them. */
  private async freezeFrames(scale: number): Promise<() => void> {
    const restores: Array<() => void> = [];

    for (const el of store.elements) {
      if (el.kind !== 'map' && el.kind !== 'inset') continue;
      const mount = this.page.querySelector<HTMLElement>(`.el[data-id="${el.id}"] .frame-map`);
      if (!mount) continue;

      const dataUrl = await this.snapshotFrame(el, scale);
      if (!dataUrl) continue;

      const img = document.createElement('img');
      img.src = dataUrl;
      img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:fill;';
      mount.parentElement?.appendChild(img);
      const previous = mount.style.visibility;
      mount.style.visibility = 'hidden';

      restores.push(() => {
        img.remove();
        mount.style.visibility = previous;
      });
    }

    return () => restores.forEach((fn) => fn());
  }

  /* ---------------- export ---------------- */

  async exportImage(dpi: number, format: 'png' | 'pdf'): Promise<void> {
    const prevZoom = this.zoom;
    const prevSelected = store.selectedElementId;
    store.selectedElementId = null;
    this.render();
    this.setZoom(1);
    await new Promise((r) => setTimeout(r, 450)); // let tiles settle

    const scale = dpi / 96;
    const thaw = await this.freezeFrames(Math.min(4, Math.max(1, scale)));
    const canvas = await html2canvas(this.page, {
      scale,
      backgroundColor: '#ffffff',
      useCORS: true,
      allowTaint: false,
      logging: false,
      width: this.page.offsetWidth,
      height: this.page.offsetHeight,
      windowWidth: this.page.offsetWidth,
      windowHeight: this.page.offsetHeight,
    });

    thaw();
    this.setZoom(prevZoom);
    store.selectedElementId = prevSelected;
    this.render();

    if (format === 'png') {
      canvas.toBlob((blob) => {
        if (!blob) { toast('PNG export failed.', 'error'); return; }
        downloadBlob(blob, `healthgis-layout-${dpi}dpi.png`, 'image/png');
        toast(`Exported PNG at ${dpi} dpi (${canvas.width} × ${canvas.height} px).`);
      }, 'image/png');
      return;
    }

    const [wmm, hmm] = this.pageSizeMm();
    const pdf = new jsPDF({
      orientation: store.page.orientation,
      unit: 'mm',
      format: [wmm, hmm],
      compress: true,
    });
    pdf.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, wmm, hmm, undefined, 'FAST');
    pdf.save(`healthgis-layout-${store.page.size}.pdf`);
    toast('Exported PDF.');
  }

  async exportSVG(): Promise<void> {
    const [wmm, hmm] = this.pageSizeMm();
    const prevSelected = store.selectedElementId;
    store.selectedElementId = null;
    this.render();
    await new Promise((r) => setTimeout(r, 350));

    const parts: string[] = [];
    for (const el of [...store.elements].sort((a, b) => a.z - b.z)) {
      const node = this.page.querySelector<HTMLElement>(`.el[data-id="${el.id}"] .el-content`);
      if (!node) continue;
      if (el.kind === 'map' || el.kind === 'inset') {
        const dataUrl = await this.snapshotFrame(el, 2);
        if (dataUrl) {
          parts.push(`<image x="${el.x}" y="${el.y}" width="${el.w}" height="${el.h}"
            href="${dataUrl}" preserveAspectRatio="none"/>`);
        }
      } else {
        const safe = node.innerHTML.replace(/&nbsp;/g, '&#160;');
        parts.push(`<foreignObject x="${el.x}" y="${el.y}" width="${el.w}" height="${el.h}">
          <div xmlns="http://www.w3.org/1999/xhtml" style="width:${el.w}mm;height:${el.h}mm;">${safe}</div>
        </foreignObject>`);
      }
    }

    store.selectedElementId = prevSelected;
    this.render();

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
      width="${wmm}mm" height="${hmm}mm" viewBox="0 0 ${wmm} ${hmm}">
      <rect width="${wmm}" height="${hmm}" fill="#ffffff"/>
      ${parts.join('\n')}
    </svg>`;
    downloadBlob(svg, `healthgis-layout-${store.page.size}.svg`, 'image/svg+xml');
    toast('Exported SVG. Map frames are embedded as raster images.');
  }

  /** Point every map frame at the main map's current view. */
  syncFramesToView(): void {
    const view = this.viewProvider?.();
    if (!view) return;
    for (const el of store.elements) {
      if (el.kind !== 'map') continue;
      el.props.lat = view.lat;
      el.props.lng = view.lng;
      el.props.zoom = view.zoom;
      const map = this.frames.get(el.id);
      map?.setView([view.lat, view.lng], view.zoom);
    }
    this.render();
  }

  /** Set the text of the first element of a kind, creating it when absent. */
  setTextFor(kind: ElementKind, text: string): void {
    let el = store.elements.find((e) => e.kind === kind);
    if (!el) {
      if (!text.trim()) return;
      el = this.add(kind);
    }
    el.props.text = text;
    this.render();
  }

  textFor(kind: ElementKind): string {
    const el = store.elements.find((e) => e.kind === kind);
    return String(el?.props.text ?? '');
  }

  invalidateFrames(): void {
    for (const m of this.frames.values()) m.invalidateSize();
  }

  refreshFrames(): void {
    for (const el of store.elements) {
      if (el.kind === 'map' || el.kind === 'inset') {
        const mount = this.page.querySelector<HTMLElement>(`.el[data-id="${el.id}"] .frame-map`);
        if (mount) this.ensureFrameMap(el, mount, false);
      }
    }
  }
}

/** Promise-wrapped image load, so a serialised SVG can be drawn to a canvas. */
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image failed to load'));
    img.src = src;
  });
}

function niceRound(m: number): number {
  const pow = 10 ** Math.floor(Math.log10(Math.max(1, m)));
  const n = m / pow;
  const step = n >= 5 ? 5 : n >= 2 ? 2 : 1;
  return step * pow;
}

function defaultsFor(kind: ElementKind, pw: number, ph: number):
  { x: number; y: number; w: number; h: number; props: Record<string, unknown> } {
  const m = 10;
  switch (kind) {
    case 'map':
      return { x: m, y: 30, w: pw - 2 * m - 55, h: ph - 30 - m - 20,
        props: { basemap: DEFAULT_BASEMAP, borderWidth: 1, borderColor: '#333333', lat: 31.52, lng: 74.35, zoom: 11 } };
    case 'inset':
      return { x: pw - 50, y: ph - 75, w: 40, h: 34,
        props: { basemap: DEFAULT_BASEMAP, borderWidth: 1, borderColor: '#333333', lat: 30.5, lng: 71.5, zoom: 6 } };
    case 'title':
      return { x: m, y: 8, w: pw - 2 * m, h: 12,
        props: { text: 'Untitled map', size: 18, align: 'center', color: '#111111' } };
    case 'subtitle':
      return { x: m, y: 20, w: pw - 2 * m, h: 8,
        props: { text: 'Subtitle', size: 11, align: 'center', color: '#444444' } };
    case 'text':
      return { x: pw - 50, y: 90, w: 40, h: 25,
        props: { text: 'Notes…', size: 8, align: 'left', valign: 'flex-start', color: '#111111' } };
    case 'legend':
      return { x: pw - 50, y: 35, w: 40, h: 55,
        props: { title: 'Legend', size: 8, borderWidth: 1, borderColor: '#555555', bg: 'rgba(255,255,255,0.92)' } };
    case 'scalebar':
      return { x: m + 4, y: ph - 22, w: 50, h: 12,
        props: { divisions: 4, style: 'alternating', size: 7, color: '#111111', barHeight: 4 } };
    case 'north':
      return { x: pw - 24, y: ph - 30, w: 13, h: 18,
        props: { variant: 'arrow', color: '#111111', size: 10, rotation: 0, showN: true } };
    case 'graticule':
      return { x: m, y: 30, w: pw - 2 * m - 55, h: ph - 30 - m - 20,
        props: { divisions: 5, color: '#999999', dash: 'dashed' } };
    case 'table':
      return { x: pw - 50, y: 95, w: 40, h: 38, props: { rows: 8, cols: 3, size: 6 } };
    case 'credits':
      return { x: m, y: ph - 12, w: pw - 2 * m - 30, h: 8,
        props: { text: 'Data: © OpenStreetMap contributors (ODbL) · Basemap: Esri, HERE, Garmin · Produced with HealthGIS',
          size: 6.5, align: 'left', color: '#555555' } };
    case 'rect':
      return { x: 40, y: 60, w: 50, h: 30, props: { fill: 'rgba(255,255,255,0.85)', borderColor: '#333333', borderWidth: 1, radius: 0 } };
    case 'line':
      return { x: 40, y: 60, w: 60, h: 4, props: { color: '#111111', weight: 2, dash: 'solid' } };
    case 'image':
      return { x: pw - 40, y: 8, w: 28, h: 18, props: { fit: 'contain', src: '' } };
    case 'neatline':
      return { x: 4, y: 4, w: pw - 8, h: ph - 8, props: { borderColor: '#111111', borderWidth: 2, outlineWidth: 1, offset: 3 } };
    default:
      return { x: 20, y: 20, w: 40, h: 20, props: {} };
  }
}
