import type { Item, Rect } from '../types';
import type { Size } from './layout';

/** Space between pages, relative to the width of a page. The page number stands in it. */
export const GAP = 0.07;
/** Width to height of a new sheet. */
const SHAPE = 1.5;

export interface Sheet {
  n: number;
  cols: number;
  /** Size of the cell holding one page. */
  cw: number;
  ch: number;
  gap: number;
  /** Top left of the first cell, relative to the item. */
  x: number;
  y: number;
}

const width = (cols: number) => cols + (cols + 1) * GAP;
const height = (rows: number, cell: number) => rows / cell + (rows + 1) * GAP;

/** Column counts worth considering: the fewest columns for each number of rows. */
function* shapes(n: number): Generator<[cols: number, rows: number]> {
  let last = 0;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    if (rows !== last) yield [cols, (last = rows)];
  }
}

/** Arrange `n` pages as large as possible in a box. `cell` is a page's width over its height. */
export function layoutSheet(n: number, cell: number, w: number, h: number): Sheet {
  let best = { cw: 0, cols: 1, rows: n };
  for (const [cols, rows] of shapes(n)) {
    const cw = Math.min(w / width(cols), h / height(rows, cell));
    if (cw > best.cw * (1 + 1e-9)) best = { cw, cols, rows };
  }
  const { cw, cols, rows } = best;
  const gap = cw * GAP;
  return {
    n, cols, cw, ch: cw / cell, gap,
    x: (w - cw * width(cols)) / 2 + gap,
    y: (h - cw * height(rows, cell)) / 2 + gap,
  };
}

/** Box for `n` pages, each in a cell `cw` wide. */
export function sheetSize(n: number, cell: number, cw: number): Size {
  let best = { w: 1, h: 1, off: Infinity };
  for (const [cols, rows] of shapes(n)) {
    const [w, h] = [width(cols), height(rows, cell)];
    const off = Math.abs(Math.log(w / h / SHAPE));
    if (off < best.off) best = { w, h, off };
  }
  return { w: best.w * cw, h: best.h * cw };
}

export const sheetOf = (it: Item) => layoutSheet(it.pages!, it.spread!.cell, it.w, it.h);

/** Cell of page `i` (from 0), relative to the item. */
export const cellRect = (s: Sheet, i: number): Rect => ({
  x: s.x + (i % s.cols) * (s.cw + s.gap),
  y: s.y + Math.floor(i / s.cols) * (s.ch + s.gap),
  w: s.cw,
  h: s.ch,
});

/** The page under a point on the canvas. */
export function pageAt(it: Item, p: { x: number; y: number }): Rect | null {
  const s = sheetOf(it);
  const col = Math.floor((p.x - it.x - s.x + s.gap / 2) / (s.cw + s.gap));
  const row = Math.floor((p.y - it.y - s.y + s.gap / 2) / (s.ch + s.gap));
  const i = row * s.cols + col;
  if (col < 0 || row < 0 || col >= s.cols || i >= s.n) return null;
  const r = cellRect(s, i);
  return { ...r, x: r.x + it.x, y: r.y + it.y };
}

/** Move a box as little as possible, along one axis, to where nothing is in the way. */
export function freeSpot(r: Rect, hits: (r: Rect) => Rect[], margin = 24): Rect {
  let best: { r: Rect; d: number } | null = null;
  for (const [dx, dy] of [[0, 1], [1, 0], [-1, 0], [0, -1]]) {
    const p = { ...r };
    for (let tries = 0; tries < 500; tries++) {
      const list = hits(p);
      if (!list.length) {
        const d = Math.abs(p.x - r.x) + Math.abs(p.y - r.y);
        if (!best || d < best.d) best = { r: p, d };
        break;
      }
      if (dx > 0) p.x = Math.max(...list.map((o) => o.x + o.w)) + margin;
      if (dx < 0) p.x = Math.min(...list.map((o) => o.x)) - margin - p.w;
      if (dy > 0) p.y = Math.max(...list.map((o) => o.y + o.h)) + margin;
      if (dy < 0) p.y = Math.min(...list.map((o) => o.y)) - margin - p.h;
    }
  }
  return best?.r ?? r;
}
