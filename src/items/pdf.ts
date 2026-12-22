import type { PDFDocumentProxy } from 'pdfjs-dist';
import { api, assets } from '../api';
import type { Item } from '../types';
import { h, icon } from '../ui/dom';
import { t } from '../ui/i18n';
import { toast } from '../ui/overlay';
import { FULL_AT, img, ItemView, queue, THUMB_AT, type ViewCtx } from './base';

/** Shared by everything that draws PDF pages. */
export const renders = queue(2);
const MAX_WIDTH = 2400;

export class PdfView extends ItemView {
  private img = img();
  private badge = h('div', { class: 'pages' });
  private doc: Promise<PDFDocumentProxy> | null = null;
  private sharp: HTMLCanvasElement | null = null;
  private wanted = 0;
  private viewer: Viewer | null = null;

  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    this.body.append(this.img, this.badge);
    this.showPages();
    this.img.onload = () => this.fitOnce(this.img.naturalWidth, this.img.naturalHeight);
    this.img.onerror = () => {
      this.img.onerror = () => this.fail();
      this.makeThumb().catch(() => this.fail());
    };
    this.img.src = assets.thumb(it.asset!);
  }

  update(it: Item) {
    super.update(it);
    this.showPages();
  }

  private showPages() {
    this.badge.textContent = this.it.pages ? t('pages', { n: this.it.pages }) : '';
  }

  private open() {
    return (this.doc ??= import('./pdfdoc').then((m) => m.openPdf(this.it.asset!)));
  }

  private async makeThumb() {
    const a = assets.get(this.it.asset);
    if (!a || a.missing) throw new Error('missing');
    await renders(async () => {
      if (this.dead) return;
      const { renderPage } = await import('./pdfdoc');
      const doc = await this.open();
      const size = (await doc.getPage(1)).getViewport({ scale: 1 });
      const canvas = await renderPage(doc, 1, Math.min(512, (512 * size.width) / size.height));
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.88));
      this.ctx.scene.patchMeta(this.it.id, { pages: doc.numPages });
      await api.putThumb(a.id, await blob!.arrayBuffer());
      assets.bump(a.id);
      if (!this.dead) this.img.src = assets.thumb(a.id);
    });
  }

  private fail() {
    if (!this.dead) this.img.replaceWith(this.label('file', 'PDF'));
  }

  lod(px: number) {
    const a = assets.get(this.it.asset);
    if (!a || a.missing) return;
    const width = (px * this.it.w) / Math.max(this.it.w, this.it.h);
    if (this.viewer) return this.viewer.setWidth(width);
    if (px < THUMB_AT) {
      this.wanted = 0;
      this.sharp?.remove();
      this.sharp = null;
      return;
    }
    if (px < FULL_AT) return;
    // Render in steps so that small zoom changes reuse the same bitmap.
    const w = Math.min(MAX_WIDTH, 512 * 2 ** Math.ceil(Math.log2(width / 512)));
    if (w <= this.wanted) return;
    this.wanted = w;
    renders(async () => {
      if (this.dead || this.wanted !== w) return;
      const { renderPage } = await import('./pdfdoc');
      const canvas = await renderPage(await this.open(), 1, w);
      if (this.dead || this.wanted !== w) return;
      canvas.className = 'sharp';
      this.sharp?.remove();
      this.sharp = canvas;
      this.img.after(canvas);
    }).catch(() => {});
  }

  activate() {
    const a = assets.get(this.it.asset);
    if (!a || a.missing) return false;
    const v = new Viewer(this.body);
    this.viewer = v;
    this.open().then(
      (doc) => {
        if (this.viewer !== v) return;
        if (this.it.pages !== doc.numPages) this.ctx.scene.patchMeta(this.it.id, { pages: doc.numPages });
        void v.show(doc);
      },
      () => {
        if (this.viewer !== v) return;
        this.doc = null;
        toast(t('pdfFailed'), 'error');
        this.ctx.deactivate(this.it.id);
      },
    );
    return true;
  }

  deactivate() {
    this.viewer?.destroy();
    this.viewer = null;
  }

  destroy() {
    super.destroy();
    this.img.onload = this.img.onerror = null;
    this.deactivate();
    this.doc?.then((d) => d.loadingTask.destroy()).catch(() => {});
  }
}

/** Scrollable pages inside the item; only pages in view hold a bitmap. */
class Viewer {
  private scroller = h('div', { class: 'pdf-scroll', tabindex: '0' });
  private count = h('span', { dir: 'auto' }, t('loading'));
  private el: HTMLElement;
  private pages: HTMLElement[] = [];
  private visible = new Set<number>();
  private rendered = new Map<number, number>();
  private doc: PDFDocumentProxy | null = null;
  private io: IntersectionObserver | null = null;
  private width = 1000;
  private dead = false;

  constructor(parent: HTMLElement) {
    const step = (d: number) => () => this.pages[this.current() + d]?.scrollIntoView({ block: 'start' });
    this.el = h('div', { class: 'live pdf-viewer' }, this.scroller,
      h('div', { class: 'pdf-bar', dir: 'ltr' },
        h('button', { type: 'button', onclick: step(-1), 'aria-label': '‹' }, icon('prev', 16)), this.count,
        h('button', { type: 'button', onclick: step(1), 'aria-label': '›' }, icon('next', 16))));
    parent.append(this.el);
    this.scroller.addEventListener('scroll', () => this.showCount(), { passive: true });
    this.scroller.focus({ preventScroll: true });
  }

  async show(doc: PDFDocumentProxy) {
    this.doc = doc;
    const first = (await doc.getPage(1)).getViewport({ scale: 1 });
    if (this.dead) return;
    for (let i = 1; i <= doc.numPages; i++)
      this.pages.push(h('div', { class: 'pdf-page', 'data-n': i, style: `aspect-ratio:${first.width}/${first.height}` }));
    this.scroller.replaceChildren(...this.pages);
    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const n = Number((e.target as HTMLElement).dataset.n);
          if (e.isIntersecting) this.visible.add(n);
          else {
            this.visible.delete(n);
            this.rendered.delete(n);
            e.target.replaceChildren();
          }
        }
        this.fill();
      },
      { root: this.scroller, rootMargin: '60% 0px' },
    );
    for (const p of this.pages) this.io.observe(p);
    this.showCount();
  }

  setWidth(px: number) {
    const w = Math.min(MAX_WIDTH, Math.max(400, px));
    if (w < this.width * 1.25 && w > this.width * 0.5) return;
    this.width = w;
    this.fill();
  }

  private fill() {
    for (const n of this.visible) {
      if (this.rendered.get(n) === this.width) continue;
      const w = this.width;
      this.rendered.set(n, w);
      const current = () => !this.dead && this.rendered.get(n) === w;
      renders(async () => {
        if (!current()) return;
        const { renderPage } = await import('./pdfdoc');
        const c = await renderPage(this.doc!, n, w);
        if (!current()) return;
        const page = this.pages[n - 1];
        page.style.aspectRatio = `${c.width}/${c.height}`;
        page.replaceChildren(c);
        // Pages of another shape shift the ones below them.
        this.showCount();
      }).catch(() => {});
    }
  }

  private current() {
    const mid = this.scroller.scrollTop + this.scroller.clientHeight / 3;
    let lo = 0;
    for (let hi = this.pages.length - 1; lo < hi; ) {
      const m = (lo + hi + 1) >> 1;
      if (this.pages[m].offsetTop <= mid) lo = m;
      else hi = m - 1;
    }
    return lo;
  }

  private showCount() {
    this.count.textContent = t('pageOf', { a: this.current() + 1, b: this.pages.length });
  }

  destroy() {
    this.dead = true;
    this.io?.disconnect();
    this.el.remove();
  }
}
