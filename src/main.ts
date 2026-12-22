import './style.css';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  arrange, duplicateSelected, itemMenu, newNote, nudge, openItem, recheckMissing, removeSelected, reorder, selectAll, toggleLock,
  togglePages,
} from './actions';
import { api } from './api';
import { interaction, renderer, scene, startInteraction } from './app';
import { isTyping } from './canvas/interact';
import { confirmLeave, doc, initAutosave, markDirty, newCanvas, onDocChange, openDialog, openPath, save, share, writeShare } from './io/document';
import { initBridge, initDrop } from './io/drop';
import { settings } from './settings';
import { applyLang, refreshToolbar, refreshZoom } from './ui/toolbar';
import { closeMenu, menuOpen } from './ui/overlay';

startInteraction({ open: (id) => void openItem(id), menu: itemMenu });
applyLang();

scene.onEdit = () => {
  markDirty();
  refreshToolbar();
};
scene.onSelection = () => renderer.request();
onDocChange(refreshToolbar);
renderer.onView = refreshZoom;
initDrop();
initAutosave();
window.addEventListener('focus', () => void recheckMissing());

window.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') {
    if (menuOpen()) closeMenu();
    else if (interaction.abort()) return;
    else if (renderer.active) renderer.deactivate();
    else {
      scene.select([]);
      renderer.request();
    }
    return;
  }
  // `code` is the physical key, so shortcuts also work with an Arabic layout.
  const ctrl = e.ctrlKey || e.metaKey;
  const run = (fn: () => unknown) => {
    e.preventDefault();
    closeMenu();
    void fn();
  };
  if (ctrl && e.code === 'KeyS') return run(() => save(e.shiftKey));
  if (isTyping(e.target) || interaction.busy) return;
  if (ctrl) {
    switch (e.code) {
      case 'KeyZ': return run(() => (e.shiftKey ? scene.redo() : scene.undo()));
      case 'KeyY': return run(() => scene.redo());
      case 'KeyA': return run(selectAll);
      case 'KeyD': return run(duplicateSelected);
      case 'KeyO': return run(openDialog);
      case 'KeyN': return run(newCanvas);
      case 'KeyE': return run(() => (scene.items.size ? share() : undefined));
      case 'Digit0': return run(() => renderer.zoomBy(1 / renderer.view.z, renderer.width / 2, renderer.height / 2));
      case 'Equal': return run(() => renderer.zoomBy(1.25, renderer.width / 2, renderer.height / 2));
      case 'Minus': return run(() => renderer.zoomBy(0.8, renderer.width / 2, renderer.height / 2));
      // Browser commands that would throw the canvas away or make no sense here.
      case 'KeyR': case 'KeyP': case 'KeyF': case 'KeyG': case 'KeyJ': case 'KeyU': return e.preventDefault();
    }
    return;
  }
  if (e.code === 'F5' || e.code === 'F3' || e.code === 'F7') return e.preventDefault();
  // Keys belong to the open viewer, or to the menu.
  if (e.altKey || renderer.active || menuOpen()) return;
  const step = e.shiftKey ? 50 : 5;
  switch (e.code) {
    case 'Delete': case 'Backspace': return run(removeSelected);
    case 'KeyF': return run(() => (e.shiftKey && scene.selection.size ? renderer.fit(scene.selection, 4) : renderer.fit()));
    case 'KeyN': return run(() => newNote());
    case 'KeyG': return run(arrange);
    case 'KeyL': return run(toggleLock);
    case 'KeyP': return run(togglePages);
    case 'BracketRight': return run(() => reorder(true));
    case 'BracketLeft': return run(() => reorder(false));
    case 'ArrowLeft': return run(() => nudge(-step, 0));
    case 'ArrowRight': return run(() => nudge(step, 0));
    case 'ArrowUp': return run(() => nudge(0, -step));
    case 'ArrowDown': return run(() => nudge(0, step));
    case 'Enter':
      if (scene.selection.size === 1 && !(e.target instanceof HTMLButtonElement)) run(() => openItem([...scene.selection][0]));
  }
});

async function start() {
  const win = getCurrentWindow();
  const first = api.startupFile();
  await Promise.all([
    initBridge(),
    listen<string>('open-file', (e) => void openPath(e.payload)),
    win.onCloseRequested(async (e) => {
      if (!(await confirmLeave())) e.preventDefault();
    }),
    settings.onTop ? win.setAlwaysOnTop(true) : null,
  ]);
  const path = await first;
  // Show the window only once it has something to show.
  if (path) await Promise.race([openPath(path), new Promise((r) => setTimeout(r, 400))]);
  await win.show();
}

void start();

if (import.meta.env.DEV) Object.assign(window, { rc: { scene, renderer, doc, api, openPath, save, writeShare } });
