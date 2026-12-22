import { getCurrentWindow } from '@tauri-apps/api/window';
import { open as pickOpen, save as pickSave } from '@tauri-apps/plugin-dialog';
import { api, assets } from '../api';
import { interaction, renderer, scene } from '../app';
import { fitRect } from '../canvas/viewport';
import { addRecent, settings, updateSettings } from '../settings';
import { formatSize, t } from '../ui/i18n';
import { dialog, toast } from '../ui/overlay';
import { cleanItems, cleanView } from './clean';

export const doc = { path: null as string | null, dirty: false };

let onChange: () => void = () => {};
export const onDocChange = (fn: () => void) => (onChange = fn);

const CANVAS_EXT = /\.(refcanvas|html?)$/i;
/** Above this, a web page gets slow enough to open that the user should know first. */
const BIG_PAGE = 300 * 1024 * 1024;

/** Counts edits, so a change made while saving still leaves the canvas dirty. */
let edits = 0;

export function docName(): string {
  return doc.path ? doc.path.split(/[\\/]/).pop()!.replace(CANVAS_EXT, '') : t('untitled');
}

export function markDirty() {
  edits++;
  if (!doc.dirty) {
    doc.dirty = true;
    refreshTitle();
  }
}

export function refreshTitle() {
  void getCurrentWindow().setTitle(`${doc.dirty ? '• ' : ''}${docName()} - RefCanvas`);
  onChange();
}

const pageFilter = () => ({ name: t('webPage'), extensions: ['html'] });
const filters = () => [{ name: t('canvasFile'), extensions: ['refcanvas'] }, pageFilter()];

let saving: Promise<boolean> | null = null;

export async function save(as = false, quiet = false): Promise<boolean> {
  if (saving) return saving;
  renderer.deactivate(); // commits a note being edited
  let path = as ? null : doc.path;
  if (!path) {
    path = await pickSave({ filters: filters(), defaultPath: doc.path ?? `${docName()}.refcanvas` });
    if (!path) return false;
    if (!CANVAS_EXT.test(path)) path += '.refcanvas';
  }
  saving = write(path, quiet).finally(() => (saving = null));
  return saving;
}

async function write(path: string, quiet: boolean): Promise<boolean> {
  const at = edits;
  if (!quiet) toast(t('saving'));
  try {
    const r = await api.save(path, renderer.view, [...scene.items.values()]);
    doc.path = r.path;
    if (edits === at) doc.dirty = false;
    addRecent(r.path);
    refreshTitle();
    if (r.unreadable.length) toast(t('savedPartly', { names: r.unreadable.join(', ') }), 'error');
    else if (!quiet) toast(t('saved'));
    return true;
  } catch (e) {
    toast(t('saveFailed', { e: String(e) }), 'error');
    return false;
  }
}

/** Write a copy that holds every file and opens in any browser; the open canvas is unaffected. */
export async function share() {
  renderer.deactivate();
  const used = new Set([...scene.items.values()].flatMap((i) => [i.asset, i.pdf]));
  const size = assets.all().reduce((n, a) => n + (used.has(a.id) && !a.missing ? a.size : 0), 0);
  if (size > BIG_PAGE) {
    const ok = await dialog(t('shareBigTitle'), t('shareBigText', { size: formatSize(size) }), [
      { label: t('cancel'), value: false },
      { label: t('shareAnyway'), value: true, primary: true },
    ]);
    if (!ok) return;
  }
  const base = doc.path?.replace(CANVAS_EXT, '') ?? docName();
  let path = await pickSave({ filters: [pageFilter()], defaultPath: base + '.html' });
  if (!path) return;
  if (!/\.html?$/i.test(path)) path += '.html';
  await writeShare(path);
}

export async function writeShare(path: string) {
  if (saving) await saving;
  toast(t('saving'), 'info', 600_000);
  try {
    const r = await api.save(path, renderer.view, [...scene.items.values()], true);
    if (r.unreadable.length) toast(t('savedPartly', { names: r.unreadable.join(', ') }), 'error');
    else toast(t('shared'), 'info', 6000);
  } catch (e) {
    toast(t('saveFailed', { e: String(e) }), 'error');
  }
}

/** Offer to save pending changes. False means the user backed out. */
export async function confirmLeave(): Promise<boolean> {
  renderer.deactivate();
  if (!doc.dirty) return true;
  if (document.querySelector('dialog[open]')) return false;
  const c = await dialog(t('unsavedTitle'), t('unsavedText', { name: docName() }), [
    { label: t('cancel'), value: 'cancel' },
    { label: t('dontSave'), value: 'drop' },
    { label: t('save'), value: 'save', primary: true },
  ]);
  if (c === 'save') return save();
  return c === 'drop';
}

export async function newCanvas() {
  if (!(await confirmLeave())) return;
  scene.load([]);
  await api.newDoc();
  assets.reset();
  renderer.setView({ x: 0, y: 0, z: 1 });
  doc.path = null;
  doc.dirty = false;
  refreshTitle();
}

export async function openDialog() {
  const p = await pickOpen({ filters: [{ name: 'RefCanvas', extensions: ['refcanvas', 'html'] }], multiple: false });
  if (p) await openPath(p);
}

export async function openPath(path: string) {
  if (!(await confirmLeave())) return;
  let o;
  try {
    o = await api.open(path);
  } catch {
    updateSettings({ recent: settings.recent.filter((p) => p !== path) });
    toast(t('openFailed'), 'error');
    return;
  }
  assets.reset(o.assets);
  renderer.view = cleanView(o.view) ?? renderer.view;
  scene.load(cleanItems(o.items));
  // The window may be a different size than when the canvas was saved.
  const all = scene.bounds();
  renderer.setView(cleanView(o.view) ?? (all ? fitRect(all, renderer.width, renderer.height) : { x: 0, y: 0, z: 1 }));
  doc.path = o.path;
  doc.dirty = false;
  addRecent(o.path);
  refreshTitle();
  if (o.hosts.length) await askHosts(o.hosts);
}

async function askHosts(hosts: string[]) {
  const unknown = hosts.filter((h) => !settings.hosts.includes(h));
  if (unknown.length) {
    const ok = await dialog(t('hostsTitle'), t('hostsText', { hosts: unknown.join(', ') }), [
      { label: t('cancel'), value: false },
      { label: t('allow'), value: true, primary: true },
    ]);
    if (ok) updateSettings({ hosts: [...settings.hosts, ...unknown] });
    else hosts = hosts.filter((h) => settings.hosts.includes(h));
  }
  if (!hosts.length) return;
  for (const a of await api.trustHosts(hosts)) assets.put(a);
  renderer.remount((it) => !!it.asset && !assets.get(it.asset)?.embedded);
}

export function initAutosave() {
  setInterval(() => {
    if (settings.autosave && doc.dirty && doc.path && !saving && !interaction.busy && !renderer.active && !document.querySelector('dialog[open]'))
      void save(false, true);
  }, 20_000);
}
