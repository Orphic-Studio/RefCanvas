import { listen } from '@tauri-apps/api/event';
import { api, assets } from '../api';
import { insertionPoint, renderer, scene, stage } from '../app';
import { isTyping } from '../canvas/interact';
import { toWorld } from '../canvas/viewport';
import { settings } from '../settings';
import { newId, type Asset, type Item } from '../types';
import { t } from '../ui/i18n';
import { toast } from '../ui/overlay';
import { addAssets, addLinks, addNote, addPaths, type Point } from './add';
import { openPath } from './document';
import { parseUriList, parseUrl } from './url';

/** Without a path the bytes travel through the page, so very large files are refused. */
const MAX_BYTES = 512 * 1024 * 1024;
const ITEMS_TYPE = 'application/x-refcanvas';

// ---- real paths ----

interface HostBridge {
  postMessageWithAdditionalObjects?(message: string, objects: ArrayLike<File>): void;
}

const waiting = new Map<string, (paths: (string | null)[]) => void>();

export async function initBridge() {
  await listen<{ token: string; paths: (string | null)[] }>('drop-paths', ({ payload }) => {
    waiting.get(payload.token)?.(payload.paths);
    waiting.delete(payload.token);
  });
}

/** Ask the host for the files' paths (see dropbridge.rs). Unknown ones are null. */
function realPaths(files: File[]): Promise<(string | null)[]> {
  const none = files.map(() => null);
  const host = (window as unknown as { chrome?: { webview?: HostBridge } }).chrome?.webview;
  if (!files.length || !host?.postMessageWithAdditionalObjects) return Promise.resolve(none);
  return new Promise((resolve) => {
    const token = newId();
    const timer = setTimeout(() => {
      waiting.delete(token);
      resolve(none);
    }, 4000);
    waiting.set(token, (paths) => {
      clearTimeout(timer);
      resolve(files.map((_, i) => paths[i] ?? null));
    });
    try {
      host.postMessageWithAdditionalObjects!('refdrop:' + token, files);
    } catch {
      waiting.get(token)?.(none);
      waiting.delete(token);
    }
  });
}

// ---- incoming data ----

async function addFiles(files: File[], embed: boolean, at: Point, fromWeb: boolean) {
  // A picture dragged from a browser is a temporary file, never something to link to.
  const paths = fromWeb ? files.map(() => null) : await realPaths(files);
  const only = files.length === 1 ? paths[0] : null;
  if (only && (/\.refcanvas$/i.test(only) || (/\.html?$/i.test(only) && (await api.isCanvas(only))))) return openPath(only);

  const slots: Promise<(Asset | null)[]>[] = [];
  const known = paths.filter((p): p is string => p !== null);
  if (known.length === files.length) return addPaths(known, embed, at);
  if (known.length) slots.push(api.addPaths(known, embed));
  for (const [i, f] of files.entries()) {
    if (paths[i]) continue;
    if (f.size > MAX_BYTES) {
      toast(t('tooBig', { name: f.name }), 'error');
      continue;
    }
    slots.push(f.arrayBuffer().then((b) => api.addBytes(f.name, f.type, b)).then((a) => [a], () => [null]));
  }
  const res = (await Promise.all(slots)).flat();
  addAssets(res.filter((a): a is Asset => a !== null), at);
  const bad = res.filter((a) => a === null).length;
  if (bad) toast(t('addFailed', { n: bad }), 'error');
}

function imageSrc(html: string): string | null {
  if (!html) return null;
  // DOMParser documents are inert: nothing is loaded or run.
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const pics = doc.querySelectorAll('img[src]');
  // Only when the picture is the whole selection, not part of a copied article.
  if (pics.length !== 1 || doc.body.textContent!.trim()) return null;
  return pics[0].getAttribute('src');
}

/** Add whatever a drop or paste carries. Reads `d` synchronously, as it expires after the event. */
function receive(d: DataTransfer, at: Point, embed: boolean) {
  const files = [...d.files];
  const links = parseUriList(d.getData('text/uri-list'));
  const text = d.getData('text/plain');
  const src = imageSrc(d.getData('text/html'));

  if (files.length) return addFiles(files, embed, at, links.length > 0 || src !== null);
  if (src && /^data:image\//i.test(src)) {
    return fetchData(src).then((a) => addAssets([a], at)).catch(() => toast(t('addFailed', { n: 1 }), 'error'));
  }
  const pic = src && parseUrl(src);
  if (pic) return addLinks([pic], at);
  if (links.length) return addLinks(links, at);
  const url = parseUrl(text);
  if (url) return addLinks([url], at);
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const urls = lines.map(parseUrl);
  if (lines.length > 1 && urls.every((u) => u !== null)) return addLinks(urls as string[], at);
  if (text.trim()) addNote(text.replace(/\r\n/g, '\n').trim(), at);
}

async function fetchData(url: string): Promise<Asset> {
  const m = /^data:([^;,]+)[^,]*;base64,(.*)$/is.exec(url);
  if (!m) throw new Error('data url');
  const bytes = Uint8Array.from(atob(m[2].replace(/\s/g, '')), (c) => c.charCodeAt(0));
  return api.addBytes('image', m[1], bytes.buffer);
}

// ---- events ----

export function initDrop() {
  let depth = 0;
  const show = (on: boolean) => stage.classList.toggle('dropping', on);
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (depth++ === 0) show(true);
  });
  window.addEventListener('dragleave', () => {
    if (--depth <= 0) {
      depth = 0;
      show(false);
    }
  });
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    const d = e.dataTransfer!;
    // Browsers offer links for "link" or "copy" only, depending on the source.
    d.dropEffect = /copy|all|uninitialized/i.test(d.effectAllowed) ? 'copy' : 'link';
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    show(false);
    if (document.querySelector('dialog[open]')) return;
    const b = stage.getBoundingClientRect();
    void receive(e.dataTransfer!, toWorld(renderer.view, e.clientX - b.left, e.clientY - b.top), settings.embed || e.altKey);
  });

  window.addEventListener('paste', (e) => {
    if (isTyping(e.target) || !e.clipboardData) return;
    e.preventDefault();
    const own = e.clipboardData.getData(ITEMS_TYPE);
    if (own && pasteItems(own)) return;
    void receive(e.clipboardData, insertionPoint(), settings.embed);
  });
  for (const type of ['copy', 'cut'] as const)
    window.addEventListener(type, (e) => {
      if (isTyping(e.target) || !scene.selection.size || String(getSelection())) return;
      e.preventDefault();
      const items = scene.selected();
      e.clipboardData!.setData(ITEMS_TYPE, JSON.stringify(items));
      const text = items.map((i) => i.url ?? i.text).filter(Boolean).join('\n');
      if (text) e.clipboardData!.setData('text/plain', text);
      if (type === 'cut') scene.edit(() => items.filter((i) => !i.locked).forEach((i) => scene.remove(i.id)));
    });
}

function pasteItems(json: string): boolean {
  let items: Item[];
  try {
    items = JSON.parse(json);
  } catch {
    return false;
  }
  // Copied from another canvas: its files are not registered here.
  if (items.some((i) => i.asset && !assets.get(i.asset))) return false;
  const p = insertionPoint();
  const x0 = Math.min(...items.map((i) => i.x));
  const y0 = Math.min(...items.map((i) => i.y));
  const x1 = Math.max(...items.map((i) => i.x + i.w));
  const y1 = Math.max(...items.map((i) => i.y + i.h));
  duplicate(items, p.x - (x0 + x1) / 2, p.y - (y0 + y1) / 2);
  return true;
}

export function duplicate(items: Item[], dx: number, dy: number) {
  let z = scene.topZ();
  const copies = [...items].sort((a, b) => a.z - b.z).map((i) => ({ ...i, id: newId(), x: i.x + dx, y: i.y + dy, z: ++z, locked: false }));
  scene.edit(() => copies.forEach((i) => scene.set(i)));
  scene.select(copies.map((i) => i.id));
  renderer.request();
}
