import { MAX_ZOOM, MIN_ZOOM } from '../canvas/viewport';
import { MAX_PAGES, type Item, type ItemKind, type Spread, type View } from '../types';
import { parseUrl } from './url';

const KINDS = new Set<ItemKind>(['image', 'pdf', 'video', 'audio', 'text', 'file', 'link', 'note']);

const num = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : null;
const str = (v: unknown, max = 100_000) => (typeof v === 'string' ? v.slice(0, max) : undefined);

function cleanSpread(raw: unknown): Spread | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const cell = num(r.cell, 0.05, 20);
  const pos = [r.x, r.y, r.ax, r.ay].map((v) => num(v, -1e7, 1e7));
  const size = [r.w, r.h, r.cw].map((v) => num(v, 1, 1e6));
  if (cell === null || pos.includes(null) || size.includes(null)) return null;
  const [x, y, ax, ay] = pos as number[];
  const [w, h, cw] = size as number[];
  return { cell, x, y, w, h, ax, ay, cw };
}

/** Validate items read from a file, which may come from anyone. Unusable ones are dropped. */
export function cleanItems(raw: unknown): Item[] {
  if (!Array.isArray(raw)) return [];
  const out: Item[] = [];
  const seen = new Set<string>();
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') continue;
    const id = str(r.id, 64);
    const kind = r.kind as ItemKind;
    const x = num(r.x, -1e7, 1e7);
    const y = num(r.y, -1e7, 1e7);
    const w = num(r.w, 1, 1e6);
    const h = num(r.h, 1, 1e6);
    if (!id || seen.has(id) || !KINDS.has(kind) || x === null || y === null || w === null || h === null) continue;
    const it: Item = { id, kind, x, y, w, h, z: Math.round(num(r.z, -1e9, 1e9) ?? 0) };
    const asset = str(r.asset, 64);
    if (asset) it.asset = asset;
    if (kind === 'link') {
      const url = parseUrl(str(r.url) ?? '');
      if (!url) continue;
      it.url = url;
      it.title = str(r.title, 500);
      it.desc = str(r.desc, 1000);
      it.site = str(r.site, 200);
      it.icon = str(r.icon, 64);
    } else if (kind === 'note') {
      it.text = str(r.text) ?? '';
      it.color = str(r.color, 20);
      it.fontSize = num(r.fontSize, 2, 2000) ?? undefined;
    } else if (!asset) continue;
    if (r.locked === true) it.locked = true;
    if (r.fitted === true) it.fitted = true;
    const pages = num(r.pages, 1, 1e6);
    if (pages) it.pages = Math.round(pages);
    const spread = asset && it.pages && it.pages <= MAX_PAGES ? cleanSpread(r.spread) : null;
    const pdf = str(r.pdf, 64);
    if (spread && kind !== 'link' && (kind === 'pdf' || pdf)) {
      it.spread = spread;
      if (pdf) it.pdf = pdf;
    }
    if (Array.isArray(r.peaks)) it.peaks = r.peaks.slice(0, 200).map((p) => num(p, 0, 1) ?? 0);
    seen.add(id);
    out.push(it);
  }
  return out;
}

export function cleanView(v: Partial<View> | null | undefined): View | null {
  const x = num(v?.x, -1e9, 1e9);
  const y = num(v?.y, -1e9, 1e9);
  const z = num(v?.z, MIN_ZOOM, MAX_ZOOM);
  return x === null || y === null || z === null ? null : { x, y, z };
}
