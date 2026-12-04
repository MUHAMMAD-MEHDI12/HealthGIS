import type { FeatureCollection } from 'geojson';

export type GeomKind = 'point' | 'line' | 'polygon' | 'mixed';

export interface LayerStyle {
  color: string;
  fillColor: string;
  fillOpacity: number;
  weight: number;
  radius: number;
  opacity: number;
  dashArray: string;
  labelField: string | null;
  /** Classified rendering: colour ramp keyed on a numeric field */
  classField?: string | null;
  classRamp?: string;
}

export interface Layer {
  id: string;
  name: string;
  data: FeatureCollection;
  kind: GeomKind;
  visible: boolean;
  style: LayerStyle;
  /** Layers produced by an analysis carry the tool name */
  derivedFrom?: string;
}

export type PageSize = 'A4' | 'A3' | 'A2' | 'Letter' | 'Poster';
export type Orientation = 'portrait' | 'landscape';

export type ElementKind =
  | 'map' | 'title' | 'subtitle' | 'text' | 'legend' | 'scalebar'
  | 'north' | 'graticule' | 'inset' | 'table' | 'credits'
  | 'rect' | 'line' | 'image' | 'neatline';

export interface LayoutElement {
  id: string;
  kind: ElementKind;
  /** position and size in millimetres on the page */
  x: number; y: number; w: number; h: number;
  z: number;
  props: Record<string, unknown>;
}

export interface Project {
  version: 1;
  layers: Layer[];
  elements: LayoutElement[];
  page: { size: PageSize; orientation: Orientation };
  view: { center: [number, number]; zoom: number; basemap: string };
}
