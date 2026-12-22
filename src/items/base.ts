import { assets } from '../api';
import { fitSize } from '../canvas/layout';
import type { Scene } from '../canvas/scene';
import type { Item } from '../types';
import { h, icon } from '../ui/dom';
import { t } from '../ui/i18n';

/** Which view shows an item. */
export const viewKind = (it: Item) => (it.spread ? 'sheet' : it.kind);

/** What a view may ask of the rest of the app. */
export interface ViewCtx {
  scene: Scene;
  deactivate(id: string): void;
  isPending(id: string): boolean;
}

/** On-screen size (device px, longer side) above which a thumbnail is too coarse. */
export const FULL_AT = 540;
/** Drop back to the thumbnail only well below that, to avoid flapping. */
export const THUMB_AT = 400;

/**
 * DOM for one item. Views exist only while the item is near the viewport.
 * The renderer owns position and size; the view owns the content.
 */
export abstract class ItemView {
  readonly el: HTMLElement;
  protected body: HTMLElement;
  readonly kind: ReturnType<typeof viewKind>;
  protected dead = false;

  constructor(protected it: Item, protected ctx: ViewCtx) {
    this.kind = viewKind(it);
    this.body = h('div', { class: 'body' });
    this.el = h('div', { class: `item kind-${this.kind}`, 'data-id': it.id }, this.body);
    const a = assets.get(it.asset);
    if (it.asset && it.kind !== 'link' && (!a || a.missing))
      this.el.append(h('div', { class: 'badge missing' }, t('missing')));
    else if (a?.embedded && a.path) this.el.append(h('div', { class: 'badge embedded', title: t('embedded') }));
  }

  update(it: Item) {
    this.it = it;
  }
  /** Called once the canvas settles, with the item's longer side in device pixels. */
  lod(_px: number) {}
  /** Make the content interactive. Returns false when there is nothing to activate. */
  activate(): boolean {
    return false;
  }
  deactivate() {}
  destroy() {
    this.dead = true;
  }

  /** On first sight of the real proportions, shrink the placeholder box to match. */
  protected fitOnce(nw: number, nh: number) {
    const it = this.ctx.scene.get(this.it.id);
    if (!it || it.fitted || !nw || !nh) return;
    const k = Math.min(it.w / nw, it.h / nh);
    const s = fitSize(nw * k, nh * k, Infinity);
    this.ctx.scene.patchMeta(it.id, { fitted: true, ...s, x: it.x + (it.w - s.w) / 2, y: it.y + (it.h - s.h) / 2 });
  }

  /** Name row used when there is no picture to show. */
  protected label(iconName: string, sub = '') {
    const a = assets.get(this.it.asset);
    return h('div', { class: 'label' }, icon(iconName, 28),
      h('div', { class: 'label-text' }, h('b', { dir: 'auto' }, a?.name ?? this.it.title ?? ''), sub ? h('span', {}, sub) : null));
  }
}

export function img(cls = ''): HTMLImageElement {
  const i = document.createElement('img');
  i.className = cls;
  i.draggable = false;
  i.alt = '';
  i.decoding = 'async';
  return i;
}

/** Run at most `n` jobs at a time, newest first (what the user is looking at now). */
export function queue(n: number) {
  const waiting: (() => void)[] = [];
  let busy = 0;
  const next = () => {
    if (busy < n && waiting.length) waiting.pop()!();
  };
  return <T>(job: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        busy++;
        job().then(resolve, reject).finally(() => {
          busy--;
          next();
        });
      });
      next();
    });
}
