import type { FeatureCollection } from 'geojson';
import type { Layer, LayoutElement, Orientation, PageSize } from './types';
import { defaultStyle, detectKind, uid } from './util';

type Listener = () => void;

class Store {
  layers: Layer[] = [];
  selectedLayerId: string | null = null;

  elements: LayoutElement[] = [];
  selectedElementId: string | null = null;
  page: { size: PageSize; orientation: Orientation } = { size: 'A4', orientation: 'landscape' };

  private listeners = new Set<Listener>();

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(): void {
    for (const fn of this.listeners) fn();
  }

  addLayer(
    name: string,
    data: FeatureCollection,
    derivedFrom?: string,
    overrides?: { style?: Partial<Layer['style']>; visible?: boolean },
  ): Layer {
    const kind = detectKind(data);
    const layer: Layer = {
      id: uid('lyr'),
      name: this.uniqueName(name),
      data,
      kind,
      visible: overrides?.visible ?? true,
      style: { ...defaultStyle(kind), ...(overrides?.style ?? {}) },
      derivedFrom,
    };
    // Analysis output sits above source data; polygons sit below points.
    this.layers.unshift(layer);
    this.selectedLayerId = layer.id;
    this.emit();
    return layer;
  }

  private uniqueName(base: string): string {
    if (!this.layers.some((l) => l.name === base)) return base;
    let i = 2;
    while (this.layers.some((l) => l.name === `${base} (${i})`)) i++;
    return `${base} (${i})`;
  }

  removeLayer(id: string): void {
    this.layers = this.layers.filter((l) => l.id !== id);
    if (this.selectedLayerId === id) this.selectedLayerId = this.layers[0]?.id ?? null;
    this.emit();
  }

  clearLayers(): void {
    this.layers = [];
    this.selectedLayerId = null;
    this.emit();
  }

  layer(id: string | null): Layer | undefined {
    return this.layers.find((l) => l.id === id);
  }

  /**
   * Recompute a layer's geometry type from its current features. A layer that
   * starts empty — a digitizing target, say — would otherwise keep whatever
   * type was guessed when it held nothing, and never show up as a valid input
   * for the tools that need polygons or lines.
   */
  refreshKind(id: string): void {
    const layer = this.layer(id);
    if (!layer) return;
    const kind = detectKind(layer.data);
    if (kind === layer.kind) return;
    layer.kind = kind;
    if (kind === 'polygon' && layer.style.fillOpacity > 0.8) layer.style.fillOpacity = 0.3;
    this.emit();
  }

  moveLayer(fromId: string, toId: string): void {
    const from = this.layers.findIndex((l) => l.id === fromId);
    const to = this.layers.findIndex((l) => l.id === toId);
    if (from < 0 || to < 0 || from === to) return;
    const [item] = this.layers.splice(from, 1);
    this.layers.splice(to, 0, item);
    this.emit();
  }

  byKind(kinds: Layer['kind'][]): Layer[] {
    return this.layers.filter((l) => kinds.includes(l.kind) || l.kind === 'mixed');
  }

  // ---- layout elements ----
  addElement(el: Omit<LayoutElement, 'id' | 'z'>): LayoutElement {
    const z = this.elements.reduce((m, e) => Math.max(m, e.z), 0) + 1;
    const full: LayoutElement = { ...el, id: uid('el'), z };
    this.elements.push(full);
    this.selectedElementId = full.id;
    this.emit();
    return full;
  }

  element(id: string | null): LayoutElement | undefined {
    return this.elements.find((e) => e.id === id);
  }

  removeElement(id: string): void {
    this.elements = this.elements.filter((e) => e.id !== id);
    if (this.selectedElementId === id) this.selectedElementId = null;
    this.emit();
  }
}

export const store = new Store();
