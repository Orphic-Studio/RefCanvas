import '../style.css';
import './viewer.css';
import { wheelFactor } from '../canvas/interact';
import { Renderer } from '../canvas/render';
import { Scene } from '../canvas/scene';
import { fitRect, toWorld, zoomAt } from '../canvas/viewport';
import { cleanItems } from '../io/clean';
import { embedUrl } from '../io/url';
import { canSpread, collapse, expand, flyToPage, measure, reveal } from '../items/spread';
import { h, icon } from '../ui/dom';
import { setLang, t } from '../ui/i18n';
import { closeMenu, menuOpen, showMenu, toast, type MenuEntry } from '../ui/overlay';
import { assets, indexPage, readCanvas } from './api';

const stage = document.getElementById('stage')!;
const scene = new Scene();
const renderer = new Renderer(stage, document.getElementById('world')!, document.getElementById('overlay') as HTMLCanvasElement, scene, {
  scene,
  deactivate: (id) => {
    if (renderer.active === id) renderer.deactivate();
  },
  isPending: () => false,
});

const fitAll = () => {
  const r = scene.bounds();
  return r && fitRect(r, renderer.width, renderer.height, Math.min(70, renderer.width * 0.05));
};

function download(id: string) {
  const a = assets.get(id);
  if (!a || a.missing || a.mime === 'inode/directory') return;
  h('a', { href: assets.url(id), download: a.name }).click();
}

const visit = (url: string) => void window.open(url, '_blank', 'noopener');

function openItem(id: string) {
  const it = scene.get(id);
  if (!it) return;
  if (it.spread) flyToPage(renderer, it, toWorld(renderer.view, lastTap.x, lastTap.y));
  else if (it.kind === 'image') renderer.flyTo(fitRect(it, renderer.width, renderer.height, 20, 8));
  else if (it.kind === 'file') download(it.asset!);
  // Video sites refuse to play inside a page opened from disk.
  else if (it.kind === 'link' && !(location.protocol.startsWith('http') && embedUrl(it.url!))) visit(it.url!);
  else if (it.kind !== 'note') renderer.activate(id);
}

/** The reader may unfold and fold PDFs too; it only changes what is on their screen. */
async function togglePages(id: string) {
  if (scene.get(id)?.spread) {
    scene.edit(() => collapse(scene, id));
    return reveal(renderer, scene, [id], false);
  }
  try {
    const m = await measure(scene.get(id)!.asset!);
    scene.edit(() => expand(scene, id, m));
    reveal(renderer, scene, [id], true);
  } catch {
    toast(t('pdfFailed'), 'error');
  }
}

function menu(x: number, y: number, id: string | null) {
  const it = id ? scene.get(id) : undefined;
  const a = it?.kind === 'link' ? undefined : assets.get(it?.asset);
  const m: MenuEntry[] = [];
  if (it?.kind === 'link')
    m.push({ label: t('openBrowser'), run: () => visit(it.url!) }, { label: t('copyLink'), run: () => void navigator.clipboard?.writeText(it.url!) });
  else if (a && !a.missing && a.mime !== 'inode/directory') m.push({ label: t('exportFile'), run: () => download(a.id) });
  if (it?.kind === 'pdf' && (it.spread || canSpread({ ...it, locked: false })))
    m.push({ label: t(it.spread ? 'hidePages' : 'showPages'), run: () => void togglePages(it.id) });
  m.push({ label: t('fit'), key: 'F', run: () => renderer.fit() });
  showMenu(m, { x, y });
}

// ---- pointer: one finger or button pans, two fingers zoom ----

const down = new Map<number, { x: number; y: number }>();
let moved = false;
let pressed: string | null = null;
let lastTap = { id: null as string | null, time: 0, x: 0, y: 0 };

const itemAt = (e: Event) => (e.target as Element).closest<HTMLElement>('.item')?.dataset.id ?? null;
const inLive = (e: Event) => !!(e.target as Element).closest('.live');

stage.addEventListener('pointerdown', (e) => {
  if (inLive(e)) return;
  if (itemAt(e) !== renderer.active) renderer.deactivate();
  if (!down.size) {
    moved = false;
    pressed = itemAt(e);
  }
  down.set(e.pointerId, { x: e.clientX, y: e.clientY });
  stage.setPointerCapture(e.pointerId);
});
stage.addEventListener('pointermove', (e) => {
  const p = down.get(e.pointerId);
  if (!p) return;
  const [dx, dy] = [e.clientX - p.x, e.clientY - p.y];
  if (!moved && Math.hypot(dx, dy) < 5) return;
  moved = true;
  const other = [...down].find(([id]) => id !== e.pointerId)?.[1];
  if (!other) {
    stage.classList.add('panning');
    renderer.panBy(dx, dy);
  } else {
    const dist = (a: { x: number; y: number }) => Math.max(1, Math.hypot(a.x - other.x, a.y - other.y));
    const now = { x: e.clientX, y: e.clientY };
    const v = zoomAt(renderer.view, (p.x + other.x) / 2, (p.y + other.y) / 2, (renderer.view.z * dist(now)) / dist(p));
    renderer.setView({ ...v, x: v.x + dx / 2, y: v.y + dy / 2 });
  }
  down.set(e.pointerId, { x: e.clientX, y: e.clientY });
});
const release = (e: PointerEvent) => {
  if (!down.delete(e.pointerId) || down.size) return;
  stage.classList.remove('panning');
  if (moved || e.type !== 'pointerup') return;
  if (e.button === 2) return menu(e.clientX, e.clientY, pressed);
  if (e.button !== 0) return;
  // Counted here because not every touch browser sends dblclick.
  const again = pressed && pressed === lastTap.id && e.timeStamp - lastTap.time < 400 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30;
  lastTap = { id: again ? null : pressed, time: e.timeStamp, x: e.clientX, y: e.clientY };
  if (again) openItem(pressed!);
};
stage.addEventListener('pointerup', release);
stage.addEventListener('pointercancel', release);
stage.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && inLive(e)) return;
  e.preventDefault();
  renderer.zoomBy(wheelFactor(e, renderer.height), e.clientX, e.clientY);
}, { passive: false });
window.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (menuOpen()) closeMenu();
    else renderer.deactivate();
  } else if (e.code === 'KeyF' && !e.ctrlKey && !e.metaKey && !renderer.active) renderer.fit();
});

// ---- start (module scripts run once the whole page has been read) ----

async function start() {
  setLang(navigator.language.startsWith('ar') ? 'ar' : 'en');
  indexPage();
  scene.load(cleanItems((await readCanvas()).items));
  const zoom = h('button', { type: 'button', class: 'zoom', dir: 'ltr', title: t('zoom100'), onclick: () =>
    renderer.zoomBy(1 / renderer.view.z, renderer.width / 2, renderer.height / 2) });
  renderer.onView = () => (zoom.textContent = Math.round(renderer.view.z * 100) + '%');
  document.getElementById('ui')!.replaceChildren(
    h('div', { class: 'toolbar' }, h('span', { class: 'viewer-name', dir: 'auto' }, document.title), h('i'),
      h('button', { type: 'button', class: 'tool', title: `${t('fit')} (F)`, 'aria-label': t('fit'), onclick: () => renderer.fit() }, icon('fit'))),
    zoom);
  renderer.setView(fitAll() ?? { x: 0, y: 0, z: 1 });
  toast(t(matchMedia('(pointer: coarse)').matches ? 'viewerTouch' : 'viewerHint'), 'info', 6000);
}

start().catch(() => {
  document.getElementById('ui')!.textContent = '';
  toast(t('openFailed'), 'error');
});
