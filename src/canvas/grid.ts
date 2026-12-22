import type { Rect } from '../types';
import { intersects } from './viewport';

const CELL = 1024;
/** Rects covering more cells than this are kept in a flat list instead. */
const MAX_CELLS = 64;

interface Entry {
  rect: Rect;
  keys: string[] | null;
}

/** Uniform-grid spatial index used for culling and marquee selection. */
export class SpatialGrid {
  private cells = new Map<string, Set<string>>();
  private big = new Set<string>();
  private entries = new Map<string, Entry>();

  set(id: string, r: Rect) {
    this.delete(id);
    const keys = this.keysFor(r);
    if (!keys) this.big.add(id);
    else
      for (const k of keys) {
        let s = this.cells.get(k);
        if (!s) this.cells.set(k, (s = new Set()));
        s.add(id);
      }
    this.entries.set(id, { rect: { x: r.x, y: r.y, w: r.w, h: r.h }, keys });
  }

  delete(id: string) {
    const e = this.entries.get(id);
    if (!e) return;
    this.entries.delete(id);
    if (!e.keys) {
      this.big.delete(id);
      return;
    }
    for (const k of e.keys) {
      const s = this.cells.get(k);
      if (!s) continue;
      s.delete(id);
      if (!s.size) this.cells.delete(k);
    }
  }

  clear() {
    this.cells.clear();
    this.big.clear();
    this.entries.clear();
  }

  query(r: Rect): Set<string> {
    const out = new Set<string>();
    const test = (id: string) => {
      if (!out.has(id) && intersects(this.entries.get(id)!.rect, r)) out.add(id);
    };
    const keys = this.keysFor(r, this.cells.size);
    // A query wider than the populated grid is cheaper as a full scan.
    if (!keys) {
      for (const id of this.entries.keys()) test(id);
      return out;
    }
    for (const id of this.big) test(id);
    for (const k of keys) {
      const s = this.cells.get(k);
      if (s) for (const id of s) test(id);
    }
    return out;
  }

  private keysFor(r: Rect, limit = MAX_CELLS): string[] | null {
    const x0 = Math.floor(r.x / CELL);
    const y0 = Math.floor(r.y / CELL);
    const x1 = Math.floor((r.x + r.w) / CELL);
    const y1 = Math.floor((r.y + r.h) / CELL);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > limit) return null;
    const keys: string[] = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) keys.push(x + ',' + y);
    return keys;
  }
}
