import { open as pickOpen, save as pickSave } from '@tauri-apps/plugin-dialog';
import { api, assets } from './api';
import { centerPoint, insertionPoint, interaction, renderer, scene } from './app';
import { packRows } from './canvas/layout';
import { fitRect, toWorld } from './canvas/viewport';
import { addLinks, addNote, addPaths, loadLink, type Point } from './io/add';
import { markDirty } from './io/document';
import { duplicate } from './io/drop';
import { embedUrl, parseUrl } from './io/url';
import { NOTE_COLORS } from './items/cards';
import { canSpread, collapse, expand, flyToPage, measure, reveal } from './items/spread';
import { settings } from './settings';
import type { Asset, Item } from './types';
import { t } from './ui/i18n';
import { clearToast, dialog, promptText, showMenu, toast, type MenuEntry } from './ui/overlay';

export async function pickFiles(at: Point = centerPoint()) {
  const p = await pickOpen({ multiple: true });
  if (p?.length) await addPaths(p, settings.embed, at);
}

export async function askLink(at: Point = centerPoint()) {
  const s = await promptText(t('linkPrompt'), t('add'));
  if (s === null || !s.trim()) return;
  const text = s.trim();
  const url = parseUrl(text) ?? (/^[^\s/:]+\.[^\s/:]{2,}(\/|$)/.test(text) ? parseUrl('https://' + text) : null);
  if (url) addLinks([url], at);
  else toast(t('badLink'), 'error');
}

export function newNote(at: Point = insertionPoint()) {
  renderer.activate(addNote('', at));
}

/** Double-click / Enter. */
export async function openItem(id: string) {
  const it = scene.get(id);
  if (!it) return;
  if (it.spread) {
    const p = interaction.pointer;
    return flyToPage(renderer, it, p.inside ? toWorld(renderer.view, p.x, p.y) : null);
  }
  const a = assets.get(it.asset);
  if (it.kind !== 'link' && it.kind !== 'note' && (!a || a.missing)) return void relink(it);
  switch (it.kind) {
    case 'image':
      return renderer.flyTo(fitRect(it, renderer.width, renderer.height, 40, 8));
    case 'file':
      return openDefault(it);
    case 'link':
      if (!renderer.activate(id)) await api.openLive(it.url!, it.title ?? '');
      return;
    default:
      renderer.activate(id);
  }
}

async function openDefault(it: Item) {
  try {
    await api.openAsset(it.asset!, false);
  } catch (e) {
    if (e !== 'risky') return toast(t('openAssetFailed'), 'error');
    const ok = await dialog(t('riskyTitle'), t('riskyText', { name: assets.get(it.asset)?.name ?? '' }), [
      { label: t('cancel'), value: false, primary: true },
      { label: t('run'), value: true },
    ]);
    if (ok) await api.openAsset(it.asset!, true).catch(() => toast(t('openAssetFailed'), 'error'));
  }
}

function assetChanged(a: Asset) {
  assets.replace(a);
  for (const it of [...scene.items.values()])
    if (it.asset === a.id && it.kind !== 'link' && it.kind !== a.kind) scene.patchMeta(it.id, { kind: a.kind });
  renderer.remount((it) => it.asset === a.id);
  markDirty();
}

/** Notice files that have come back, e.g. a reconnected drive. */
export async function recheckMissing() {
  const lost = assets.all().filter((a) => a.missing);
  const back = (await Promise.all(lost.map((a) => api.assetInfo(a.id)))).filter((a): a is Asset => !!a && !a.missing);
  if (!back.length) return;
  for (const a of back) assets.replace(a);
  const ids = new Set(back.map((a) => a.id));
  renderer.remount((it) => ids.has(it.asset ?? ''));
}

async function relink(it: Item) {
  const old = assets.get(it.asset);
  if (!old) return;
  const p = await pickOpen({ multiple: false, defaultPath: old.path ?? undefined });
  if (!p) return;
  try {
    const a = await api.relink(old.id, p);
    // Pages made from the previous file no longer apply.
    scene.edit(() => [...scene.items.values()].forEach((i) => i.asset === a.id && i.pdf && collapse(scene, i.id)));
    assetChanged(a);
  } catch {
    toast(t('addFailed', { n: 1 }), 'error');
  }
}

/** Assets of the given items that can be embedded and are not yet. */
const embeddable = (items: Iterable<Item>) => {
  const out = new Map<string, Asset>();
  for (const it of items) {
    const a = assets.get(it.asset);
    if (a && !a.embedded && a.mime !== 'inode/directory') out.set(a.id, a);
  }
  return [...out.values()];
};

export async function embedItems(items: Iterable<Item>) {
  let ok = 0;
  let bad = 0;
  for (const a of embeddable(items)) {
    try {
      assetChanged(await api.embed(a.id));
      ok++;
    } catch {
      bad++;
    }
  }
  if (bad) toast(t('embedFailed', { n: bad }), 'error');
  else toast(t('embedDone', { n: ok }));
}

async function unembed(it: Item) {
  const a = assets.get(it.asset)!;
  try {
    return assetChanged(await api.unembed(a.id, null));
  } catch {
    // The original is gone, so the content needs a new home on disk.
  }
  const to = await pickSave({ defaultPath: a.name });
  if (!to) return;
  try {
    assetChanged(await api.unembed(a.id, to));
  } catch {
    toast(t('openAssetFailed'), 'error');
  }
}

async function exportFile(it: Item) {
  const a = assets.get(it.asset)!;
  const to = await pickSave({ defaultPath: a.name });
  if (to) await api.exportAsset(a.id, to).then(() => toast(t('saved')), () => toast(t('openAssetFailed'), 'error'));
}

// ---- pages ----

const APPS: [RegExp, string][] = [
  [/^(pp|od?p)/, 'Microsoft PowerPoint'], [/^(xls|ods)/, 'Microsoft Excel'], [/^vsd/, 'Microsoft Visio'], [/./, 'Microsoft Word'],
];

function pagesError(e: unknown, a: Asset): string {
  switch (e) {
    case 'no-office':
      return t('needOffice', { app: APPS.find(([r]) => r.test(a.ext))![1] });
    case 'protected':
      return t('protected');
    case 'timeout':
      return t('pagesSlow');
    default:
      return t('pagesFailed', { name: a.name });
  }
}

let preparing = false;

/** Lay out every page of the selected documents on the canvas, or fold them up again. */
export async function togglePages() {
  const list = scene.selected().filter(canSpread);
  if (!list.length) {
    const open = scene.selected().filter((i) => i.spread && !i.locked).map((i) => i.id);
    scene.edit(() => open.forEach((id) => collapse(scene, id)));
    return reveal(renderer, scene, open, false);
  }
  if (preparing) return;
  preparing = true;
  const ready = new Map<string, () => void>();
  let problem = '';
  try {
    for (const it of list) {
      const a = assets.get(it.asset)!;
      try {
        if (it.kind !== 'pdf') toast(t('preparing', { name: a.name }), 'info', 600_000);
        const pdf = it.kind === 'pdf' ? undefined : await api.pagesOf(a.id);
        // The item may have been deleted, or the canvas replaced, in the meantime.
        if (scene.get(it.id)?.asset !== a.id) continue;
        if (pdf) assets.put(pdf);
        const m = await measure(pdf?.id ?? a.id);
        if (it.kind === 'pdf' && m.pages === 1) {
          scene.patchMeta(it.id, { pages: 1 });
          problem = t('onePage');
        } else ready.set(it.id, () => expand(scene, it.id, m, pdf));
      } catch (e) {
        problem = pagesError(e, a);
      }
    }
  } finally {
    preparing = false;
  }
  scene.edit(() => ready.forEach((f) => f()));
  clearToast();
  if (problem) toast(problem, 'error');
  reveal(renderer, scene, [...ready.keys()], true);
}

// ---- selection ----

export function removeSelected() {
  scene.edit(() => scene.selected().filter((i) => !i.locked).forEach((i) => scene.remove(i.id)));
}

export function duplicateSelected() {
  if (scene.selection.size) duplicate(scene.selected(), 28, 28);
}

export function reorder(front: boolean) {
  const list = scene.selected().sort((a, b) => a.z - b.z);
  scene.edit(() => {
    let z = front ? scene.topZ() + 1 : scene.bottomZ() - list.length;
    for (const it of list) scene.patch(it.id, { z: z++ });
  });
}

export function toggleLock() {
  const list = scene.selected();
  const lock = list.some((i) => !i.locked);
  scene.edit(() => list.forEach((i) => scene.patch(i.id, { locked: lock })));
}

export function nudge(dx: number, dy: number) {
  scene.edit(() => scene.selected().filter((i) => !i.locked).forEach((i) => scene.patch(i.id, { x: i.x + dx, y: i.y + dy })));
}

/** Tidy the selection into rows, in reading order, around its current center. */
export function arrange() {
  const list = scene.selected().filter((i) => !i.locked);
  if (list.length < 2) return;
  const b = scene.bounds(list.map((i) => i.id))!;
  const row = list.reduce((s, i) => s + i.h, 0) / list.length;
  list.sort((p, q) => Math.round((p.y - b.y) / row) - Math.round((q.y - b.y) / row) || p.x - q.x);
  const { pos, w, h } = packRows(list);
  scene.edit(() =>
    list.forEach((it, i) => scene.patch(it.id, { x: b.x + b.w / 2 - w / 2 + pos[i].x, y: b.y + b.h / 2 - h / 2 + pos[i].y })),
  );
}

export const selectAll = () => {
  scene.select(scene.items.keys());
  renderer.request();
};

// ---- context menu ----

const COLOR_NAMES = {
  ar: ['أصفر', 'برتقالي', 'أخضر', 'أزرق', 'بنفسجي', 'كريمي', 'داكن'],
  en: ['Yellow', 'Orange', 'Green', 'Blue', 'Purple', 'Cream', 'Dark'],
};

export function itemMenu(x: number, y: number, id: string | null) {
  const it = id ? scene.get(id) : undefined;
  if (!it) {
    const at = insertionPoint();
    return showMenu([
      { label: t('addFiles') + '…', run: () => void pickFiles(at) },
      { label: t('addLink') + '…', run: () => void askLink(at) },
      { label: t('addNote'), key: 'N', run: () => newNote(at) },
      'sep',
      { label: t('selectAll'), key: 'Ctrl+A', disabled: !scene.items.size, run: selectAll },
      { label: t('fit'), key: 'F', disabled: !scene.items.size, run: () => renderer.fit() },
    ], { x, y });
  }
  const sel = scene.selected();
  const a = it.kind === 'link' ? undefined : assets.get(it.asset);
  const m: MenuEntry[] = [];
  if (sel.length === 1) {
    if (it.kind === 'link') {
      if (embedUrl(it.url!)) m.push({ label: t('play'), run: () => void openItem(it.id) });
      m.push(
        { label: t('openLive'), run: () => void api.openLive(it.url!, it.title ?? '') },
        { label: t('openBrowser'), run: () => void api.openExternal(it.url!) },
        { label: t('copyLink'), run: () => void navigator.clipboard.writeText(it.url!) },
        { label: t('refreshLink'), run: () => void loadLink(it.id) },
        'sep',
      );
    } else if (it.kind === 'note') {
      m.push(
        { label: t('edit'), key: 'Enter', run: () => void openItem(it.id) },
        {
          swatches: NOTE_COLORS.map((color, i) => ({ color, name: COLOR_NAMES[settings.lang][i] })),
          current: it.color ?? NOTE_COLORS[0],
          pick: (color) => scene.edit(() => scene.patch(it.id, { color })),
        },
        'sep',
      );
    } else if (!a || a.missing) {
      m.push({ label: t('relink'), run: () => void relink(it) }, 'sep');
    } else {
      if (it.kind === 'video' || it.kind === 'audio') m.push({ label: t('play'), key: 'Enter', run: () => void openItem(it.id) });
      if (!it.spread && (it.kind === 'pdf' || it.kind === 'text')) m.push({ label: t('view'), key: 'Enter', run: () => void openItem(it.id) });
      m.push({ label: t('openDefault'), run: () => void openDefault(it) });
      if (a.path && !a.embedded) m.push({ label: t('reveal'), run: () => void api.reveal(a.id).catch(() => toast(t('missing'), 'error')) });
      if (a.mime !== 'inode/directory') m.push({ label: t('exportFile'), run: () => void exportFile(it) });
      if (a.embedded) m.push({ label: t('unembed'), run: () => void unembed(it) });
      m.push('sep');
    }
  }
  if (sel.some(canSpread)) m.push({ label: t('showPages'), key: 'P', run: () => void togglePages() }, 'sep');
  else if (sel.some((i) => i.spread && !i.locked)) m.push({ label: t('hidePages'), key: 'P', run: () => void togglePages() }, 'sep');
  if (embeddable(sel).some((e) => !e.missing)) m.push({ label: t('embed'), run: () => void embedItems(sel) });
  if (sel.length > 1) m.push({ label: t('arrange'), key: 'G', run: arrange });
  m.push(
    { label: t('front'), key: ']', run: () => reorder(true) },
    { label: t('back'), key: '[', run: () => reorder(false) },
    { label: t('duplicate'), key: 'Ctrl+D', run: duplicateSelected },
    { label: sel.some((i) => !i.locked) ? t('lock') : t('unlock'), key: 'L', run: toggleLock },
    'sep',
    { label: t('delete'), key: 'Del', disabled: sel.every((i) => i.locked), run: removeSelected },
  );
  showMenu(m, { x, y });
}
