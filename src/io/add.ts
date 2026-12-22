import { api, assets } from '../api';
import { pendingLinks, renderer, scene } from '../app';
import { fitSize, packRows, type Size } from '../canvas/layout';
import { markDirty } from './document';
import { newId, type Asset, type Item } from '../types';
import { t } from '../ui/i18n';
import { toast } from '../ui/overlay';

export interface Point {
  x: number;
  y: number;
}

export const LINK_W = 320;
const LINK_H = 128;
const LINK_PIC_H = 168;

/** Initial box. Items whose proportions are not known yet shrink to fit it later. */
function boxFor(a: Asset): Size & { fitted?: boolean } {
  switch (a.kind) {
    case 'image':
      return a.width && a.height ? { ...fitSize(a.width, a.height, 480), fitted: true } : { w: 360, h: 360 };
    case 'pdf':
      return { w: 360, h: 509 };
    case 'video':
      return { w: 480, h: 360 };
    case 'audio':
      return { w: 360, h: 132, fitted: true };
    case 'text':
      return { w: 380, h: 300, fitted: true };
    default:
      return { w: 220, h: 210, fitted: true };
  }
}

/** Lay new items out around a point, as one undo step, and select them. */
function insert(list: Omit<Item, 'x' | 'y' | 'z'>[], at: Point) {
  const { pos, w, h } = packRows(list);
  // Pasting repeatedly in one spot would stack things exactly; step aside instead.
  const taken = () => {
    for (const i of scene.items.values())
      if (Math.abs(i.x + i.w / 2 - at.x) < 8 && Math.abs(i.y + i.h / 2 - at.y) < 8) return true;
    return false;
  };
  while (taken()) at = { x: at.x + 32, y: at.y + 32 };
  let z = scene.topZ();
  scene.edit(() => {
    list.forEach((it, i) => scene.set({ ...it, x: at.x - w / 2 + pos[i].x, y: at.y - h / 2 + pos[i].y, z: ++z }));
  });
  scene.select(list.map((i) => i.id));
  renderer.request();
}

export function addAssets(list: Asset[], at: Point) {
  if (!list.length) return;
  insert(list.map((a) => ({ id: newId(), kind: assets.put(a).kind, asset: a.id, ...boxFor(a) })), at);
}

export async function addPaths(paths: string[], embed: boolean, at: Point) {
  const res = await api.addPaths(paths, embed);
  const ok = res.filter((a): a is Asset => a !== null);
  addAssets(ok, at);
  if (ok.length < res.length) toast(t('addFailed', { n: res.length - ok.length }), 'error');
}

export function addLinks(urls: string[], at: Point) {
  // Leave room for the picture; the card shrinks if there turns out to be none.
  const items = urls.map((url) => ({ id: newId(), kind: 'link' as const, url, w: LINK_W, h: LINK_H + LINK_PIC_H }));
  insert(items, at);
  for (const it of items) void loadLink(it.id);
}

export async function loadLink(id: string) {
  const url = scene.get(id)?.url;
  if (!url || pendingLinks.has(id)) return;
  pendingLinks.add(id);
  renderer.redrawLink(id);
  try {
    const m = await api.fetchLink(url);
    for (const a of [m.image, m.icon, m.file]) if (a) assets.put(a);
    const it = scene.get(id);
    // The item may have been deleted, or the canvas replaced, in the meantime.
    if (!it || it.url !== url) return;
    if (m.file) {
      const box = boxFor(m.file);
      scene.patchMeta(id, { kind: m.file.kind, asset: m.file.id, url: undefined, ...box, x: it.x + (it.w - box.w) / 2, y: it.y });
    } else {
      const asset = m.image?.id ?? it.asset;
      scene.patchMeta(id, {
        title: m.title || it.title, desc: m.desc || it.desc, site: m.site || it.site,
        asset, icon: m.icon?.id ?? it.icon, fitted: true, h: !it.fitted && !asset ? LINK_H : it.h,
      });
    }
    markDirty();
  } catch {
    const it = scene.get(id);
    if (!it) return;
    if (!it.fitted) scene.patchMeta(id, { fitted: true, h: LINK_H });
    toast(t('linkFailed'), 'error');
  } finally {
    pendingLinks.delete(id);
    renderer.redrawLink(id);
  }
}

export function addNote(text: string, at: Point): string {
  const id = newId();
  // Rough height for pasted text; the user can resize from there.
  const lines = text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 26)), 0);
  insert([{ id, kind: 'note', text, w: 260, h: Math.min(700, Math.max(160, lines * 27 + 40)), fitted: true }], at);
  return id;
}
