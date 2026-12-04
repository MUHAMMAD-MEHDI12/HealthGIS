import type { Layer, LayoutElement, Orientation, PageSize } from '../types';

/**
 * Session persistence.
 *
 * Layers hold whole road networks, so this is IndexedDB rather than
 * localStorage, whose few megabytes a single city's streets would blow past.
 * Saves are debounced: analysis can rewrite the store several times a second.
 */

const DB_NAME = 'healthgis';
const STORE = 'session';
const KEY = 'current';

export interface SavedSession {
  version: 1;
  savedAt: string;
  layers: Layer[];
  elements: LayoutElement[];
  page: { size: PageSize; orientation: Orientation };
  view: { center: [number, number]; zoom: number; basemap: string };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable.'));
  });
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let inFlight = false;

/** Queue a save. Repeated calls inside the delay collapse into one write. */
export function scheduleSave(build: () => SavedSession, delayMs = 1500): void {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNow(build), delayMs);
}

export async function saveNow(build: () => SavedSession): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(build(), KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Save failed.'));
    });
    db.close();
  } catch {
    // A full disk or a private window with storage disabled must not break the
    // app; the session simply will not survive a reload.
  } finally {
    inFlight = false;
  }
}

export async function loadSession(): Promise<SavedSession | null> {
  try {
    const db = await openDb();
    const value = await new Promise<SavedSession | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve(req.result as SavedSession | undefined);
      req.onerror = () => reject(req.error ?? new Error('Load failed.'));
    });
    db.close();
    return value && value.version === 1 ? value : null;
  } catch {
    return null;
  }
}

export async function clearSession(): Promise<void> {
  clearTimeout(saveTimer);
  try {
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch { /* nothing to clear */ }
}

/* ------------------------------------------------------------------ */
/* Undo                                                                */
/* ------------------------------------------------------------------ */

export interface Snapshot {
  layers: Layer[];
  elements: LayoutElement[];
  page: { size: PageSize; orientation: Orientation };
}

/**
 * Undo history.
 *
 * Feature geometry is shared by reference rather than deep-cloned — a road
 * network is megabytes and twenty copies of one would exhaust memory. Only the
 * containers are copied, which is enough because tools build new collections
 * instead of editing existing ones in place, and digitizing appends to an array
 * whose copy is taken here.
 */
export class History {
  private past: Snapshot[] = [];
  private future: Snapshot[] = [];
  private limit = 25;

  push(snap: Snapshot): void {
    this.past.push(clone(snap));
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }

  undo(current: Snapshot): Snapshot | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(clone(current));
    return prev;
  }

  redo(current: Snapshot): Snapshot | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(clone(current));
    return next;
  }

  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }

  clear(): void { this.past = []; this.future = []; }
}

function clone(snap: Snapshot): Snapshot {
  return {
    layers: snap.layers.map((l) => ({
      ...l,
      style: { ...l.style },
      data: { type: 'FeatureCollection', features: l.data.features.slice() } as Layer['data'],
    })),
    elements: snap.elements.map((e) => ({ ...e, props: { ...e.props } })),
    page: { ...snap.page },
  };
}
