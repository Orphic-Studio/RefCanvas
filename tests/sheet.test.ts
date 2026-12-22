import { describe, expect, it } from 'vitest';
import { Scene } from '../src/canvas/scene';
import { cellRect, freeSpot, layoutSheet, pageAt, sheetOf, sheetSize } from '../src/canvas/sheet';
import { intersects } from '../src/canvas/viewport';
import { cleanItems } from '../src/io/clean';
import { collapse, expand } from '../src/items/spread';
import type { Item, Rect } from '../src/types';

const A4 = 210 / 297;
const pdf = (extra: Partial<Item> = {}): Item => ({ id: 'p', kind: 'pdf', asset: 'a', x: 100, y: 50, w: 360, h: 360 / A4, z: 1, fitted: true, ...extra });

describe('sheet layout', () => {
  it('fills the box it was sized for, at any scale', () => {
    for (const cell of [A4, 16 / 9, 1])
      for (let n = 1; n <= 130; n++) {
        const { w, h } = sheetSize(n, cell, 360);
        const cols = layoutSheet(n, cell, w, h).cols;
        for (const k of [1, 0.137, 7.3]) {
          const s = layoutSheet(n, cell, w * k, h * k);
          expect(s.cw).toBeCloseTo(360 * k, 6);
          expect(s.cols).toBe(cols);
          const last = cellRect(s, n - 1);
          expect(last.y + last.h + s.gap).toBeCloseTo(h * k, 5);
        }
      }
  });
  it('reflows when the box changes shape', () => {
    expect(layoutSheet(12, A4, 4000, 500).cols).toBe(12);
    expect(layoutSheet(12, A4, 300, 9000).cols).toBe(1);
  });
  it('finds the page under a point', () => {
    const it0 = pdf({ pages: 12, ...sheetSize(12, A4, 360), spread: { cell: A4, x: 0, y: 0, w: 1, h: 1, ax: 0, ay: 0, cw: 360 } });
    const s = sheetOf(it0);
    for (let i = 0; i < 12; i++) {
      const c = cellRect(s, i);
      const r = pageAt(it0, { x: it0.x + c.x + c.w / 2, y: it0.y + c.y + c.h / 2 })!;
      expect(r.x).toBeCloseTo(it0.x + c.x);
      expect(r.y).toBeCloseTo(it0.y + c.y);
    }
    expect(pageAt(it0, { x: -999, y: 0 })).toBeNull();
  });
  it('steps aside as little as needed', () => {
    const others: Rect[] = [{ x: 200, y: 0, w: 100, h: 100 }, { x: 330, y: 0, w: 100, h: 100 }];
    const hits = (r: Rect) => others.filter((o) => intersects(o, r));
    expect(freeSpot({ x: 0, y: 0, w: 50, h: 50 }, hits)).toMatchObject({ x: 0, y: 0 });
    expect(freeSpot({ x: 0, y: 0, w: 210, h: 90 }, hits)).toMatchObject({ x: -34, y: 0 });
  });
});

describe('spread', () => {
  const m = { pages: 12, cell: A4, first: A4 };
  const scene = (...items: Item[]) => {
    const s = new Scene();
    s.load(items);
    return s;
  };
  it('keeps the first page in place and folds back exactly', () => {
    const s = scene(pdf());
    s.edit(() => expand(s, 'p', m));
    const open = s.get('p')!;
    const c = cellRect(sheetOf(open), 0);
    expect([open.x + c.x, open.y + c.y, c.w, c.h].map(Math.round)).toEqual([100, 50, 360, 509]);
    s.edit(() => collapse(s, 'p'));
    const back = s.get('p')!;
    expect(back.spread).toBeUndefined();
    for (const k of ['x', 'y', 'w', 'h'] as const) expect(back[k]).toBeCloseTo(pdf()[k]);
    s.undo();
    expect(s.get('p')!.spread).toBeTruthy();
    s.undo();
    expect(s.get('p')).toEqual(pdf());
  });
  it('does not cover neighbors, but leaves notes on the page alone', () => {
    const near = { ...pdf({ id: 'n', x: 500 }) };
    const note: Item = { id: 'note', kind: 'note', x: 120, y: 80, w: 50, h: 50, z: 9 };
    const s = scene(pdf(), near, note);
    s.edit(() => expand(s, 'p', m));
    expect(intersects(s.get('p')!, near)).toBe(false);
    s.edit(() => collapse(s, 'p'));
    expect(s.get('p')!.x).toBeCloseTo(100);
    const alone = scene(pdf(), note);
    alone.edit(() => expand(alone, 'p', m));
    expect(alone.get('p')!.x).toBeCloseTo(100 - 360 * 0.07);
  });
  it('folds in place, at the new size, after being moved and resized', () => {
    const s = scene(pdf());
    s.edit(() => expand(s, 'p', m));
    const o = s.get('p')!;
    s.edit(() => s.patch('p', { x: 5000, y: 5000, w: o.w * 2, h: o.h * 2 }));
    s.edit(() => collapse(s, 'p'));
    expect(s.get('p')).toMatchObject({ x: 5000, y: 5000 });
    expect(s.get('p')!.w).toBeCloseTo(720);
  });
  it('survives saving, and is dropped when unusable', () => {
    const s = scene(pdf());
    s.edit(() => expand(s, 'p', m));
    const it0 = JSON.parse(JSON.stringify(s.get('p')));
    expect(JSON.parse(JSON.stringify(cleanItems([it0])))).toEqual([it0]);
    for (const bad of [{ spread: 1 }, { spread: { ...it0.spread, cell: 0 / 0 } }, { pages: 1e6 }, { pages: undefined }, { kind: 'file' }])
      expect(cleanItems([{ ...it0, ...bad }])[0].spread).toBeUndefined();
  });
});
