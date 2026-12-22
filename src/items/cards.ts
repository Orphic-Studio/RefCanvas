import { assets, readRange } from '../api';
import { embedUrl } from '../io/url';
import type { Item } from '../types';
import { h, icon } from '../ui/dom';
import { formatSize, t } from '../ui/i18n';
import { img, ItemView, type ViewCtx } from './base';

const PREVIEW = 4096;
const MAX_TEXT = 2 * 1024 * 1024;

/** Decode text of unknown encoding; old Arabic files are usually Windows-1256. */
export function decodeText(buf: ArrayBuffer, truncated: boolean): string {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  try {
    // `stream` tolerates a character cut in half at the end of a partial read.
    return new TextDecoder('utf-8', { fatal: true }).decode(b, { stream: truncated });
  } catch {
    return new TextDecoder('windows-1256').decode(b);
  }
}

export class TextView extends ItemView {
  private pre = h('pre', { dir: 'auto' });
  private live = false;

  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    const a = assets.get(it.asset);
    this.body.append(h('div', { class: 'caption', dir: 'auto' }, a?.name ?? ''), this.pre);
    if (a && !a.missing) void this.load(PREVIEW);
  }

  private async load(limit: number) {
    try {
      const buf = await readRange(this.it.asset!, 0, limit);
      if (!this.dead && this.live === limit > PREVIEW) this.pre.textContent = decodeText(buf, buf.byteLength >= limit);
    } catch {
      /* the missing badge already says it */
    }
  }

  activate() {
    if (assets.get(this.it.asset)?.missing) return false;
    this.live = true;
    this.pre.classList.add('live');
    this.pre.tabIndex = 0;
    this.pre.focus({ preventScroll: true });
    void this.load(MAX_TEXT);
    return true;
  }

  deactivate() {
    this.live = false;
    this.pre.classList.remove('live');
    this.pre.removeAttribute('tabindex');
    this.pre.scrollTop = 0;
    this.pre.textContent = this.pre.textContent!.slice(0, PREVIEW);
  }
}

export class FileView extends ItemView {
  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    const a = assets.get(it.asset);
    const pic = img('file-pic');
    pic.onerror = () => pic.replaceWith(icon('file', 56));
    pic.src = assets.thumb(it.asset!);
    this.body.append(h('div', { class: 'file-top' }, pic),
      h('div', { class: 'file-text' }, h('b', { dir: 'auto' }, a?.name ?? ''),
        h('span', { dir: 'auto' }, a?.mime === 'inode/directory' ? t('folder') : formatSize(a?.size ?? 0))));
  }
}

export class LinkView extends ItemView {
  private frame: HTMLIFrameElement | null = null;

  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    this.draw();
  }

  update(it: Item) {
    const p = this.it;
    super.update(it);
    if (p.title !== it.title || p.desc !== it.desc || p.asset !== it.asset || p.icon !== it.icon || p.url !== it.url) this.draw();
  }

  /** Redraw after the fetch state changed. */
  draw() {
    const { it } = this;
    let host = '';
    try {
      host = new URL(it.url!).hostname.replace(/^www\./, '');
    } catch {
      /* shown without a host */
    }
    const parts: HTMLElement[] = [];
    if (it.asset) {
      const pic = img();
      pic.onerror = () => {
        // Formats without a thumbnail, such as AVIF.
        pic.onerror = null;
        pic.src = assets.url(it.asset!);
      };
      pic.src = assets.thumb(it.asset);
      parts.push(h('div', { class: 'link-pic' }, pic, embedUrl(it.url ?? '') ? h('div', { class: 'play' }, icon('play', 28)) : null));
    }
    const site = h('div', { class: 'link-site' });
    if (it.icon) {
      const fav = img('favicon');
      fav.onerror = () => fav.remove();
      fav.src = assets.url(it.icon);
      site.append(fav);
    }
    site.append(h('span', { dir: 'auto' }, this.ctx.isPending(it.id) ? t('loading') : it.site || host));
    parts.push(h('div', { class: 'link-text' }, site, h('b', { dir: 'auto' }, it.title || it.url || ''),
      it.desc ? h('p', { dir: 'auto' }, it.desc) : null));
    this.body.replaceChildren(...parts);
    if (this.frame) this.body.append(this.frame);
  }

  activate() {
    const src = embedUrl(this.it.url ?? '');
    if (!src) return false;
    const f = h('iframe', {
      class: 'live', src, allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture',
      referrerpolicy: 'strict-origin-when-cross-origin', sandbox: 'allow-scripts allow-same-origin allow-popups allow-presentation',
    });
    this.frame = f;
    this.body.append(f);
    return true;
  }

  deactivate() {
    this.frame?.remove();
    this.frame = null;
  }
}

export const NOTE_COLORS = ['#f2d479', '#f3a987', '#a9cfa4', '#9cc4dc', '#d3b5dd', '#e9e4d8', '#2b2f35'];

export class NoteView extends ItemView {
  private text = h('div', { class: 'note-text', dir: 'auto' });
  private area: HTMLTextAreaElement | null = null;

  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    this.body.append(this.text);
    this.draw();
  }

  update(it: Item) {
    super.update(it);
    this.draw();
  }

  private draw() {
    const { it } = this;
    const color = NOTE_COLORS.includes(it.color ?? '') ? it.color! : NOTE_COLORS[0];
    this.body.style.background = color;
    this.body.classList.toggle('dark', color === '#2b2f35');
    this.body.style.fontSize = `${it.fontSize ?? 18}px`;
    this.text.textContent = it.text || (this.area ? '' : t('notePlaceholder'));
    this.text.classList.toggle('placeholder', !it.text);
  }

  activate() {
    const a = h('textarea', { class: 'live note-text', dir: 'auto', 'aria-label': t('addNote'), placeholder: t('notePlaceholder') });
    a.value = this.it.text ?? '';
    this.area = a;
    this.text.hidden = true;
    this.body.append(a);
    a.focus({ preventScroll: true });
    a.setSelectionRange(a.value.length, a.value.length);
    return true;
  }

  deactivate() {
    const a = this.area;
    if (!a) return;
    this.area = null;
    this.text.hidden = false;
    a.remove();
    if (a.value !== (this.it.text ?? '')) this.ctx.scene.edit(() => this.ctx.scene.patch(this.it.id, { text: a.value }));
    else this.draw();
  }
}
