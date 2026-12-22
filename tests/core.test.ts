import { describe, expect, it } from 'vitest';
import { SpatialGrid } from '../src/canvas/grid';
import { fitSize, packRows } from '../src/canvas/layout';
import { Scene } from '../src/canvas/scene';
import { fitRect, intersects, MAX_ZOOM, toScreen, toWorld, visibleRect, zoomAt } from '../src/canvas/viewport';
import { embedUrl, parseUriList, parseUrl } from '../src/io/url';
import type { Item } from '../src/types';

const item = (id: string, x = 0, y = 0, extra: Partial<Item> = {}): Item => ({
  id, kind: 'image', x, y, w: 100, h: 100, z: 0, ...extra,
});

describe('viewport', () => {
  it('keeps the point under the cursor fixed while zooming', () => {
    const v = { x: 37, y: -120, z: 0.8 };
    const before = toWorld(v, 400, 300);
    const after = toWorld(zoomAt(v, 400, 300, 3.1), 400, 300);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });
  it('keeps the anchor fixed when the zoom is clamped', () => {
    const v = { x: 10, y: 10, z: 10 };
    const n = zoomAt(v, 200, 200, 999);
    expect(n.z).toBe(MAX_ZOOM);
    expect(toWorld(n, 200, 200).x).toBeCloseTo(toWorld(v, 200, 200).x);
  });
  it('fits a rect inside the window, centered', () => {
    const r = { x: 500, y: 500, w: 4000, h: 1000 };
    const v = fitRect(r, 1000, 800);
    const c = toScreen(v, 2500, 1000);
    expect(c.x).toBeCloseTo(500);
    expect(c.y).toBeCloseTo(400);
    const vis = visibleRect(v, 1000, 800);
    expect(vis.x).toBeLessThanOrEqual(r.x);
    expect(vis.x + vis.w).toBeGreaterThanOrEqual(r.x + r.w);
  });
});

describe('SpatialGrid', () => {
  it('matches a brute-force search, including huge and negative rects', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const g = new SpatialGrid();
    const all = new Map<string, { x: number; y: number; w: number; h: number }>();
    for (let i = 0; i < 400; i++) {
      const big = i % 50 === 0;
      const r = {
        x: rnd() * 40000 - 20000, y: rnd() * 40000 - 20000,
        w: rnd() * (big ? 30000 : 800), h: rnd() * (big ? 30000 : 800),
      };
      g.set('i' + i, r);
      all.set('i' + i, r);
    }
    for (let i = 0; i < 100; i++) {
      const r = { x: rnd() * 40000 - 20000, y: rnd() * 40000 - 20000, w: rnd() * 9000, h: rnd() * 9000 };
      g.set('i' + i, r);
      all.set('i' + i, r);
      g.delete('i' + (i + 200));
      all.delete('i' + (i + 200));
    }
    for (const size of [300, 5000, 100000]) {
      for (let i = 0; i < 20; i++) {
        const q = { x: rnd() * 40000 - 20000, y: rnd() * 40000 - 20000, w: size, h: size };
        const want = [...all].filter(([, r]) => intersects(r, q)).map(([id]) => id).sort();
        expect([...g.query(q)].sort()).toEqual(want);
      }
    }
  });
});

describe('Scene history', () => {
  it('collapses a drag into one undo step', () => {
    const s = new Scene();
    s.edit(() => s.set(item('a')));
    s.begin();
    for (let i = 1; i <= 30; i++) s.patch('a', { x: i });
    s.commit();
    expect(s.get('a')!.x).toBe(30);
    s.undo();
    expect(s.get('a')!.x).toBe(0);
    s.undo();
    expect(s.get('a')).toBeUndefined();
    s.redo();
    s.redo();
    expect(s.get('a')!.x).toBe(30);
    expect(s.canRedo).toBe(false);
  });
  it('restores deleted items to the spatial index', () => {
    const s = new Scene();
    s.edit(() => s.set(item('a', 50, 50)));
    s.edit(() => s.remove('a'));
    expect(s.query({ x: 0, y: 0, w: 200, h: 200 }).size).toBe(0);
    s.undo();
    expect([...s.query({ x: 0, y: 0, w: 200, h: 200 })]).toEqual(['a']);
  });
  it('drops the redo stack on a new edit and ignores empty edits', () => {
    const s = new Scene();
    s.edit(() => s.set(item('a')));
    s.undo();
    s.edit(() => {});
    expect(s.canRedo).toBe(true);
    s.edit(() => s.set(item('b')));
    expect(s.canRedo).toBe(false);
  });
  it('rolls back an abandoned transaction', () => {
    const s = new Scene();
    s.edit(() => s.set(item('a')));
    s.begin();
    s.patch('a', { x: 99 });
    s.set(item('b'));
    s.rollback();
    expect(s.get('a')!.x).toBe(0);
    expect(s.get('b')).toBeUndefined();
  });
  it('keeps metadata across undo', () => {
    const s = new Scene();
    s.edit(() => s.set(item('a')));
    s.edit(() => s.patch('a', { x: 5 }));
    s.patchMeta('a', { pages: 12 });
    s.undo();
    expect(s.get('a')).toMatchObject({ x: 0, pages: 12 });
  });
});

describe('layout', () => {
  it('packs without overlaps', () => {
    const sizes = Array.from({ length: 40 }, (_, i) => ({ w: 100 + ((i * 53) % 300), h: 80 + ((i * 31) % 260) }));
    const { pos } = packRows(sizes);
    const rects = pos.map((p, i) => ({ ...p, ...sizes[i] }));
    for (let i = 0; i < rects.length; i++)
      for (let j = i + 1; j < rects.length; j++) expect(intersects(rects[i], rects[j])).toBe(false);
  });
  it('never scales up', () => {
    expect(fitSize(4000, 2000, 400)).toEqual({ w: 400, h: 200 });
    expect(fitSize(50, 20, 400)).toEqual({ w: 50, h: 20 });
  });
});

describe('urls', () => {
  it('recognizes only whole http(s) URLs', () => {
    expect(parseUrl(' https://example.com/a?b=1 ')).toBe('https://example.com/a?b=1');
    expect(parseUrl('www.example.com')).toBe('https://www.example.com/');
    expect(parseUrl('see https://example.com')).toBeNull();
    expect(parseUrl('javascript:alert(1)')).toBeNull();
    expect(parseUrl('file:///C:/x')).toBeNull();
  });
  it('reads uri lists', () => {
    expect(parseUriList('# hi\r\nhttps://a.com/\r\nhttps://b.com/')).toEqual(['https://a.com/', 'https://b.com/']);
  });
  it('builds player URLs', () => {
    expect(embedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s')).toContain('/embed/dQw4w9WgXcQ?autoplay=1&start=42');
    expect(embedUrl('https://youtu.be/dQw4w9WgXcQ')).toContain('/embed/dQw4w9WgXcQ');
    expect(embedUrl('https://vimeo.com/76979871')).toBe('https://player.vimeo.com/video/76979871?autoplay=1');
    expect(embedUrl('https://example.com/watch?v=dQw4w9WgXcQ')).toBeNull();
  });
});
