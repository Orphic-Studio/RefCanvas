import type { PDFDocumentProxy } from 'pdfjs-dist';
import { assets } from '../api';
import { cellRect, sheetOf, type Sheet } from '../canvas/sheet';
import { MAX_PAGES, type Item } from '../types';
import { h } from '../ui/dom';
import { t } from '../ui/i18n';
import { ItemView, type ViewCtx } from './base';
import { renders } from './pdf';

/** Widths, in device pixels, at which pages are drawn. */
const LEVELS = [192, 384, 768, 1536, 2400];
/** Pages up to this width are kept as small pictures, which cost little to hold and to move. */
const KEEP = 384;
const CACHE = 2000;

/** Small pictures of pages drawn so far, so that scrolling back or reopening shows them at once. */
const cache = new Map<string, string>();

function remember(key: string, url: string) {
  cache.set(key, url);
  if (cache.size <= CACHE) return;
  const [old, oldUrl] = cache.entries().next().value!;
  cache.delete(old);
  URL.revokeObjectURL(oldUrl);
}

interface Page {
  el: HTMLElement;
  visible: boolean;
  /** Level shown now, and the one being drawn. */
  have: number;
  want: number;
}

/** All pages of a document side by side. Only pages near the window are drawn. */
export class SheetView extends ItemView {
  private pages: Page[] = [];
  private sheet!: Sheet;
  private doc: Promise<PDFDocumentProxy> | null = null;
  private io: IntersectionObserver;
  private scale = 0;
  private timer = 0;

  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    this.io = new IntersectionObserver((entries) => this.seen(entries), { root: document.getElementById('stage'), rootMargin: '200px' });
    this.layout();
  }

  update(it: Item) {
    super.update(it);
    this.layout();
  }

  private get source() {
    return this.it.pdf ?? this.it.asset!;
  }

  private layout() {
    const old = this.sheet as Sheet | undefined;
    const s = (this.sheet = sheetOf(this.it));
    // Page numbers are sized by it.
    this.body.style.fontSize = s.cw * 0.045 + 'px';
    if (old?.n !== s.n) {
      this.io.disconnect();
      this.pages = Array.from({ length: s.n }, (_, i) => ({
        el: h('div', { class: 'sheet-page', 'data-n': i + 1 }), visible: false, have: 0, want: 0,
      }));
      this.body.replaceChildren(...this.pages.map((p) => p.el));
      for (const p of this.pages) this.io.observe(p.el);
    } else if (old.cols === s.cols && Math.abs(old.x / old.cw - s.x / s.cw) + Math.abs(old.y / old.cw - s.y / s.cw) < 1e-6) return;
    // In percent: resizing the item in proportion then needs no work per page.
    const px = (v: number) => (v / this.it.w) * 100 + '%';
    const py = (v: number) => (v / this.it.h) * 100 + '%';
    this.pages.forEach((p, i) => {
      const r = cellRect(s, i);
      Object.assign(p.el.style, { left: px(r.x), top: py(r.y), width: px(r.w), height: py(r.h) });
    });
  }

  private seen(entries: IntersectionObserverEntry[]) {
    for (const e of entries) {
      const n = Number((e.target as HTMLElement).dataset.n);
      const p = this.pages[n - 1];
      if (p?.el !== e.target) continue;
      p.visible = e.isIntersecting;
      if (p.visible || p.have <= KEEP) continue;
      // Give up the large bitmap.
      p.have = 0;
      p.el.replaceChildren();
      this.showCached(p, n, KEEP);
    }
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.fill(), 60);
  }

  lod(px: number) {
    this.scale = px / Math.max(this.it.w, this.it.h);
    this.fill();
  }

  private key = (n: number, level: number) => `${this.source} ${assets.get(this.source)?.size} ${n} ${level}`;

  /** Show the best small picture there is. True when it is good enough for `level`. */
  private showCached(p: Page, n: number, level: number): boolean {
    for (const l of [KEEP, LEVELS[0]]) {
      const url = l > p.have && cache.get(this.key(n, l));
      if (!url) continue;
      p.have = l;
      void this.showPicture(p, url, l);
      break;
    }
    return p.have >= level;
  }

  private async showPicture(p: Page, url: string, level: number) {
    const i = document.createElement('img');
    i.draggable = false;
    i.alt = '';
    i.src = url;
    // Swap only when ready, which avoids a flash. A picture already replaced by a better one is dropped.
    await i.decode().catch(() => {});
    if (!this.dead && p.have === level) this.put(p, i, i.naturalWidth / i.naturalHeight);
  }

  private put(p: Page, el: HTMLElement, ratio: number) {
    // Pages of another shape than the cell are centered in it.
    el.className = ratio > this.it.spread!.cell ? 'wide' : 'tall';
    p.el.classList.add('drawn');
    p.el.replaceChildren(el);
  }

  private open() {
    return (this.doc ??= import('./pdfdoc')
      .then((m) => m.openPdf(this.source))
      .then((doc) => {
        const n = Math.min(doc.numPages, MAX_PAGES);
        // A linked file may have changed since.
        if (!this.dead && n !== this.it.pages) this.ctx.scene.patchMeta(this.it.id, { pages: n });
        return doc;
      }));
  }

  private fill() {
    const a = assets.get(this.source);
    if (this.dead || !this.scale || !a || a.missing) return;
    const need = this.sheet.cw * this.scale * 0.9;
    const level = LEVELS.find((l) => l >= need) ?? LEVELS[LEVELS.length - 1];
    // The queue takes the newest job first, so the first page goes in last.
    for (let i = this.pages.length - 1; i >= 0; i--) {
      const p = this.pages[i];
      if (!p.visible || p.want === level || this.showCached(p, i + 1, level)) continue;
      p.want = level;
      void this.draw(p, i + 1, level);
    }
  }

  private async draw(p: Page, n: number, level: number) {
    const wanted = () => !this.dead && p.visible && p.want === level;
    try {
      await renders(async () => {
        if (!wanted()) return;
        const { renderPage } = await import('./pdfdoc');
        const canvas = await renderPage(await this.open(), n, level);
        if (level <= KEEP) {
          const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
          remember(this.key(n, level), URL.createObjectURL(blob!));
        }
        if (!wanted()) return;
        if (level <= KEEP) this.showCached(p, n, level);
        else {
          p.have = level;
          this.put(p, canvas, canvas.width / canvas.height);
        }
      });
    } catch {
      if (!this.dead) this.fail();
    } finally {
      if (p.want === level) p.want = 0;
    }
  }

  private fail() {
    // Without the document nothing more can be drawn; a single bad page just stays blank.
    this.doc?.catch(() => {
      if (!this.dead && !this.body.querySelector('.label')) this.body.append(this.label('file', t('pdfFailed')));
      this.scale = 0;
    });
  }

  destroy() {
    super.destroy();
    clearTimeout(this.timer);
    this.io.disconnect();
    this.doc?.then((d) => d.loadingTask.destroy()).catch(() => {});
  }
}
