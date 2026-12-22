import { describe, expect, it } from 'vitest';
import { cleanItems, cleanView } from '../src/io/clean';
import { decodeText } from '../src/items/cards';

const base = { id: 'a', kind: 'note', x: 0, y: 0, w: 10, h: 10, z: 1 };

describe('cleanItems', () => {
  it('keeps valid items exactly', () => {
    const items = [
      { ...base, text: 'hi', color: '#a9cfa4' },
      { ...base, id: 'b', kind: 'pdf', asset: 'x1', pages: 12, fitted: true, x: 212.16666666666666 },
      { ...base, id: 'c', kind: 'link', url: 'https://example.com/', title: 'T', locked: true },
    ];
    expect(JSON.parse(JSON.stringify(cleanItems(items)))).toEqual(items);
  });
  it('drops items that are broken or could do harm', () => {
    const bad = [
      null, 5, {}, { ...base, kind: 'script' }, { ...base, x: 'NaN' }, { ...base, w: 0 / 0 }, { ...base, id: '' },
      { ...base, kind: 'link', url: 'javascript:alert(1)' }, { ...base, kind: 'link', url: 'file:///C:/x.exe' },
      { ...base, kind: 'image' },
    ];
    expect(cleanItems(bad)).toEqual([]);
    expect(cleanItems('x')).toEqual([]);
    expect(cleanItems([base, base])).toHaveLength(1);
  });
  it('checks the view', () => {
    expect(cleanView({ x: 1, y: 2, z: 0.5 })).toEqual({ x: 1, y: 2, z: 0.5 });
    expect(cleanView({ x: 1, y: 2, z: 1e9 })!.z).toBeLessThan(100);
    expect(cleanView(null)).toBeNull();
    expect(cleanView({ x: 1 })).toBeNull();
  });
});

describe('decodeText', () => {
  const bytes = (...b: number[]) => new Uint8Array(b).buffer;
  it('reads UTF-8, including one cut mid-character', () => {
    const full = new TextEncoder().encode('مرحبا');
    expect(decodeText(full.buffer, false)).toBe('مرحبا');
    expect(decodeText(full.slice(0, 9).buffer, true)).toBe('مرحب');
  });
  it('falls back to Windows-1256 and honors UTF-16 marks', () => {
    expect(decodeText(bytes(0xe3, 0xd1, 0xcd, 0xc8, 0xc7), false)).toBe('مرحبا');
    expect(decodeText(bytes(0xff, 0xfe, 0x45, 0x06), false)).toBe('م');
  });
});
