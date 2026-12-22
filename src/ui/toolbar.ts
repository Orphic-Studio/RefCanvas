import { getCurrentWindow } from '@tauri-apps/api/window';
import { askLink, embedItems, newNote, pickFiles } from '../actions';
import { centerPoint, renderer, scene } from '../app';
import { doc, docName, newCanvas, openDialog, openPath, refreshTitle, save, share } from '../io/document';
import { settings, updateSettings } from '../settings';
import { h, icon } from './dom';
import { setLang, t, type Key, type Lang } from './i18n';
import { closeMenu, showMenu, showPanel } from './overlay';

const ui = document.getElementById('ui')!;
let bar: HTMLElement;
let name: HTMLElement;
let undo: HTMLButtonElement;
let redo: HTMLButtonElement;
let zoom: HTMLButtonElement;
let empty: HTMLElement;

function button(ic: string, label: Key, key: string, run: (el: HTMLElement) => void, menu = false) {
  const b: HTMLButtonElement = h('button', {
    type: 'button', class: 'tool', title: key ? `${t(label)} (${key})` : t(label), 'aria-label': t(label),
    'data-menu': menu || undefined, onclick: () => run(b),
  }, icon(ic));
  return b;
}

/** Build (or rebuild, after a language change) the permanent UI. */
export function buildToolbar() {
  bar?.remove();
  zoom?.remove();
  empty?.remove();
  name = h('span', { class: 'doc-name', dir: 'auto' });
  const file: HTMLButtonElement = h('button', { type: 'button', class: 'tool wide', 'data-menu': true, 'aria-label': t('file'), onclick: () => fileMenu(file) },
    icon('menu'), name);
  undo = button('undo', 'undo', 'Ctrl+Z', () => scene.undo());
  redo = button('redo', 'redo', 'Ctrl+Y', () => scene.redo());
  bar = h('div', { class: 'toolbar', role: 'toolbar' }, file, h('i'),
    button('files', 'addFiles', '', () => void pickFiles()),
    button('link', 'addLink', '', () => void askLink()),
    button('note', 'addNote', 'N', () => newNote(centerPoint())), h('i'),
    undo, redo, h('i'),
    button('save', 'save', 'Ctrl+S', () => void save()),
    button('share', 'share', 'Ctrl+E', () => void share()),
    button('settings', 'settings', '', (b) => settingsPanel(b), true));
  zoom = h('button', { type: 'button', class: 'zoom', title: t('zoom100'), dir: 'ltr', onclick: () => {
    renderer.zoomBy(1 / renderer.view.z, renderer.width / 2, renderer.height / 2);
  } });
  empty = h('div', { class: 'empty' }, h('h1', {}, t('emptyTitle')), h('p', {}, t('emptyText')));
  ui.append(empty, bar, zoom);
  refreshToolbar();
  refreshZoom();
}

export function refreshToolbar() {
  name.textContent = (doc.dirty ? '• ' : '') + docName();
  undo.disabled = !scene.canUndo;
  redo.disabled = !scene.canRedo;
  empty.hidden = scene.items.size > 0;
}

export function refreshZoom() {
  zoom.textContent = Math.round(renderer.view.z * 100) + '%';
}

function fileMenu(anchor: HTMLElement) {
  const recent = settings.recent.filter((p) => p !== doc.path).slice(0, 6);
  showMenu([
    { label: t('new'), key: 'Ctrl+N', run: () => void newCanvas() },
    { label: t('open'), key: 'Ctrl+O', run: () => void openDialog() },
    { label: t('save'), key: 'Ctrl+S', run: () => void save() },
    { label: t('saveAs'), key: 'Ctrl+Shift+S', run: () => void save(true) },
    { label: t('share'), key: 'Ctrl+E', disabled: !scene.items.size, run: () => void share() },
    'sep',
    { label: t('embedAll'), disabled: !scene.items.size, run: () => void embedItems(scene.items.values()) },
    ...(recent.length ? ['sep' as const, { heading: t('recent') }] : []),
    ...recent.map((p) => ({ label: p.split(/[\\/]/).pop()!.replace(/\.refcanvas$/i, ''), run: () => void openPath(p) })),
  ], anchor);
}

function settingsPanel(anchor: HTMLElement) {
  if (document.querySelector('.panel')) return closeMenu();
  const choice = <T extends string>(options: [T, string][], value: T, pick: (v: T) => void) => {
    const row = h('div', { class: 'segmented' });
    for (const [v, label] of options)
      row.append(h('button', {
        type: 'button', 'aria-pressed': String(v === value), onclick: (e: Event) => {
          for (const b of row.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
          pick(v);
        },
      }, label));
    return row;
  };
  const check = (label: string, value: boolean, set: (v: boolean) => void) => {
    const box = h('input', { type: 'checkbox', onchange: () => set(box.checked) });
    box.checked = value;
    return h('label', { class: 'check' }, box, label);
  };
  const panel = h('div', { class: 'menu panel' },
    h('h3', {}, t('language')),
    choice<Lang>([['ar', 'العربية'], ['en', 'English']], settings.lang, (lang) => {
      updateSettings({ lang });
      applyLang();
      closeMenu();
    }),
    h('h3', {}, t('newFiles')),
    choice([['link', t('modeLink')], ['embed', t('modeEmbed')]], settings.embed ? 'embed' : 'link', (v) => updateSettings({ embed: v === 'embed' })),
    h('p', {}, t('modeHint')),
    check(t('onTop'), settings.onTop, (onTop) => {
      updateSettings({ onTop });
      void getCurrentWindow().setAlwaysOnTop(onTop);
    }),
    check(t('autosave'), settings.autosave, (autosave) => updateSettings({ autosave })),
    h('p', {}, t('autosaveHint')),
    h('h3', {}, t('shortcuts')),
    h('ul', {}, ...(['scPan', 'scZoom', 'scOpen', 'scFit', 'scPages', 'scNote'] as Key[]).map((k) => h('li', {}, t(k)))));
  showPanel(panel, anchor);
}

export function applyLang() {
  setLang(settings.lang);
  buildToolbar();
  refreshTitle();
  renderer.remount(() => true);
}
