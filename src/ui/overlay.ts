import { h } from './dom';
import { t } from './i18n';

const root = () => document.getElementById('ui')!;

// ---- toasts ----

let toastEl: HTMLElement | null = null;
let toastTimer = 0;

export function toast(text: string, kind: 'info' | 'error' = 'info', ms = kind === 'error' ? 7000 : 2200) {
  toastEl?.remove();
  clearTimeout(toastTimer);
  toastEl = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status', dir: 'auto' }, text);
  root().append(toastEl);
  toastTimer = window.setTimeout(() => toastEl?.remove(), ms);
}

export const clearToast = () => toastEl?.remove();

// ---- dialogs ----

export interface DialogButton<T> {
  label: string;
  value: T;
  primary?: boolean;
}

/** Resolves with the chosen value, or `null` when dismissed. */
export function dialog<T>(title: string, body: string | HTMLElement, buttons: DialogButton<T>[]): Promise<T | null> {
  return new Promise((resolve) => {
    const el = h('dialog', { class: 'dialog' }, h('h2', {}, title), typeof body === 'string' ? h('p', { dir: 'auto' }, body) : body);
    let result: T | null = null;
    const row = h('div', { class: 'dialog-buttons' });
    for (const b of buttons)
      row.append(
        h('button', {
          type: 'button',
          class: b.primary ? 'primary' : '',
          autofocus: b.primary && typeof body === 'string',
          onclick: () => {
            result = b.value;
            el.close();
          },
        }, b.label),
      );
    el.append(row);
    el.addEventListener('close', () => {
      el.remove();
      resolve(result);
    });
    root().append(el);
    el.showModal();
  });
}

export async function promptText(title: string, action: string, value = ''): Promise<string | null> {
  const input = h('input', { type: 'text', class: 'field', dir: 'ltr', 'aria-label': title, value });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    input.closest('dialog')!.querySelector<HTMLButtonElement>('.primary')!.click();
  });
  const p = dialog(title, input, [
    { label: t('cancel'), value: false },
    { label: action, value: true, primary: true },
  ]);
  input.focus();
  return (await p) ? input.value : null;
}

// ---- menus ----

export type MenuEntry =
  | { label: string; key?: string; run: () => void; disabled?: boolean; checked?: boolean }
  | { swatches: { color: string; name: string }[]; current?: string; pick: (c: string) => void }
  | { heading: string }
  | 'sep';

let menuEl: HTMLElement | null = null;

export function closeMenu() {
  menuEl?.remove();
  menuEl = null;
}

export const menuOpen = () => menuEl !== null;

/** Show a menu at a point, or below an anchor element, keeping it inside the window. */
export function showMenu(entries: MenuEntry[], at: { x: number; y: number } | HTMLElement) {
  closeMenu();
  const el = h('div', { class: 'menu', role: 'menu' });
  for (const e of entries) {
    if (e === 'sep') el.append(h('hr'));
    else if ('heading' in e) el.append(h('div', { class: 'menu-heading' }, e.heading));
    else if ('swatches' in e) {
      const row = h('div', { class: 'swatches' });
      for (const s of e.swatches)
        row.append(
          h('button', {
            type: 'button', class: s.color === e.current ? 'swatch on' : 'swatch', title: s.name, 'aria-label': s.name,
            style: `background:${s.color}`,
            onclick: () => {
              closeMenu();
              e.pick(s.color);
            },
          }),
        );
      el.append(row);
    } else
      el.append(
        h('button', {
          type: 'button', role: 'menuitem', disabled: !!e.disabled, class: e.checked ? 'checked' : '',
          onclick: () => {
            closeMenu();
            e.run();
          },
        }, h('span', { dir: 'auto' }, e.label), e.key ? h('kbd', { dir: 'ltr' }, e.key) : null),
      );
  }
  el.addEventListener('keydown', (ev) => {
    const list = [...el.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (ev.key === 'ArrowDown') list[(i + 1) % list.length]?.focus();
    else if (ev.key === 'ArrowUp') list[(i - 1 + list.length) % list.length]?.focus();
    else return;
    ev.preventDefault();
  });
  place(el, at);
  menuEl = el;
  el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
}

export function showPanel(el: HTMLElement, anchor: HTMLElement) {
  closeMenu();
  place(el, anchor);
  menuEl = el;
}

function place(el: HTMLElement, at: { x: number; y: number } | HTMLElement) {
  root().append(el);
  const rtl = document.documentElement.dir === 'rtl';
  const { offsetWidth: w, offsetHeight: hh } = el;
  let x: number;
  let y: number;
  if (at instanceof HTMLElement) {
    const r = at.getBoundingClientRect();
    x = rtl ? r.right - w : r.left;
    y = r.bottom + 8;
  } else {
    x = rtl ? at.x - w : at.x;
    y = at.y + hh > innerHeight - 8 ? at.y - hh : at.y;
  }
  el.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
  el.style.top = Math.max(8, Math.min(y, innerHeight - hh - 8)) + 'px';
}

window.addEventListener(
  'pointerdown',
  (e) => {
    if (menuEl && !menuEl.contains(e.target as Node) && !(e.target as Element).closest?.('[data-menu]')) closeMenu();
  },
  true,
);
window.addEventListener('blur', closeMenu);
