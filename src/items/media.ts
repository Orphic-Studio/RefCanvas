import { api, assets, readAll } from '../api';
import type { Item } from '../types';
import { h, icon } from '../ui/dom';
import { formatSize, t } from '../ui/i18n';
import { toast } from '../ui/overlay';
import { FULL_AT, img, ItemView, queue, THUMB_AT, type ViewCtx } from './base';

export class ImageView extends ItemView {
  private img = img();
  private full = false;
  private loading: HTMLImageElement | null = null;

  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    const a = assets.get(it.asset);
    this.body.append(this.img);
    this.img.onload = () => this.fitOnce(this.img.naturalWidth, this.img.naturalHeight);
    this.img.onerror = () => {
      this.img.onerror = null;
      // No thumbnail for this format: let the browser try the file itself.
      if (!this.full && this.canShowFull()) {
        this.full = true;
        this.img.onerror = () => this.fail();
        this.img.src = assets.url(it.asset!);
      } else this.fail();
    };
    // Animation and vectors are lost in a thumbnail.
    this.full = !!a && !a.missing && (a.ext === 'gif' || a.ext === 'svg');
    this.img.src = this.full ? assets.url(it.asset!) : assets.thumb(it.asset!);
  }

  private canShowFull() {
    const a = assets.get(this.it.asset);
    return !!a && !a.missing && !['tif', 'tiff', 'tga'].includes(a.ext);
  }

  private fail() {
    if (!this.dead) this.body.replaceChildren(this.label('file'));
  }

  lod(px: number) {
    const a = assets.get(this.it.asset);
    if (!a || !this.canShowFull() || a.ext === 'gif' || a.ext === 'svg') return;
    if (px > FULL_AT && !this.full && !this.loading) {
      const next = new Image();
      this.loading = next;
      next.src = assets.url(a.id);
      // Decode off-screen so the swap does not stall a frame.
      next.decode().then(
        () => {
          if (this.dead || this.loading !== next) return;
          this.loading = null;
          this.full = true;
          this.img.onerror = null;
          this.img.src = next.src;
        },
        () => {
          if (this.loading === next) this.loading = null;
        },
      );
    } else if (px < THUMB_AT) {
      this.cancel();
      if (this.full) {
        this.full = false;
        this.img.src = assets.thumb(a.id);
      }
    }
  }

  private cancel() {
    if (this.loading) this.loading.src = '';
    this.loading = null;
  }

  destroy() {
    super.destroy();
    this.cancel();
    this.img.onload = this.img.onerror = null;
    this.img.src = '';
  }
}

const frames = queue(2);

/** Grab a frame when Windows has no thumbnail for the video. */
function captureFrame(id: string): Promise<{ blob: Blob; w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    const done = (e?: Error) => {
      clearTimeout(timer);
      v.onloadedmetadata = v.onseeked = v.onerror = null;
      v.removeAttribute('src');
      v.load();
      if (e) reject(e);
    };
    const timer = setTimeout(() => done(new Error('timeout')), 15000);
    v.crossOrigin = 'anonymous';
    v.muted = true;
    v.preload = 'auto';
    v.onerror = () => done(new Error('video'));
    v.onloadedmetadata = () => {
      v.currentTime = Math.min(1, (v.duration || 0) / 10);
    };
    v.onseeked = () => {
      const { videoWidth: w, videoHeight: hh } = v;
      const k = Math.min(1, 512 / Math.max(w, hh, 1));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * k));
      c.height = Math.max(1, Math.round(hh * k));
      c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
      c.toBlob((blob) => {
        done(blob && w ? undefined : new Error('frame'));
        if (blob && w) resolve({ blob, w, h: hh });
      }, 'image/jpeg', 0.84);
    };
    v.src = assets.url(id);
  });
}

export class VideoView extends ItemView {
  private img = img();
  private video: HTMLVideoElement | null = null;

  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    this.body.append(this.img, h('div', { class: 'play' }, icon('play', 28)));
    this.img.onload = () => this.fitOnce(this.img.naturalWidth, this.img.naturalHeight);
    this.img.onerror = () => {
      this.img.onerror = () => this.noPicture();
      const a = assets.get(it.asset);
      if (!a || a.missing) return this.noPicture();
      frames(() => (this.dead ? Promise.reject(new Error('gone')) : captureFrame(a.id)))
        .then(async ({ blob }) => {
          await api.putThumb(a.id, await blob.arrayBuffer());
          assets.bump(a.id);
          if (!this.dead) this.img.src = assets.thumb(a.id);
        })
        .catch(() => this.noPicture());
    };
    this.img.src = assets.thumb(it.asset!);
  }

  private noPicture() {
    if (this.dead) return;
    this.img.replaceWith(this.label('play', formatSize(assets.get(this.it.asset)?.size ?? 0)));
  }

  activate() {
    const a = assets.get(this.it.asset);
    if (!a || a.missing) return false;
    const v = h('video', { class: 'live' });
    v.controls = true;
    v.autoplay = true;
    v.onloadedmetadata = () => this.fitOnce(v.videoWidth, v.videoHeight);
    v.onerror = () => {
      if (this.video !== v) return;
      toast(t('playFailed'), 'error');
      this.ctx.deactivate(this.it.id);
    };
    v.src = assets.url(a.id);
    this.video = v;
    this.body.append(v);
    v.focus();
    return true;
  }

  deactivate() {
    const v = this.video;
    this.video = null;
    if (!v) return;
    v.pause();
    v.removeAttribute('src');
    v.load();
    v.remove();
  }

  destroy() {
    super.destroy();
    this.img.onload = this.img.onerror = null;
  }
}

const decodes = queue(1);
const PEAKS = 96;
const MAX_DECODE = 40 * 1024 * 1024;

async function computePeaks(id: string): Promise<number[]> {
  const buf = await readAll(id);
  const audio = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(buf);
  const data = audio.getChannelData(0);
  const step = Math.max(1, Math.floor(data.length / PEAKS));
  const peaks: number[] = [];
  let max = 0;
  for (let i = 0; i < PEAKS; i++) {
    let p = 0;
    const end = Math.min(data.length, (i + 1) * step);
    // Sampling every few values is plenty for a bar this coarse.
    for (let j = i * step; j < end; j += 8) p = Math.max(p, Math.abs(data[j]));
    peaks.push(p);
    max = Math.max(max, p);
  }
  return peaks.map((p) => Math.round((p / (max || 1)) * 100) / 100);
}

export class AudioView extends ItemView {
  private wave = h('div', { class: 'wave' });
  private audio: HTMLAudioElement | null = null;

  constructor(it: Item, ctx: ViewCtx) {
    super(it, ctx);
    const a = assets.get(it.asset);
    this.body.append(this.label('audio', formatSize(a?.size ?? 0)), this.wave);
    this.draw();
    if (!it.peaks && a && !a.missing && a.size < MAX_DECODE)
      decodes(() => (this.dead ? Promise.reject(new Error('gone')) : computePeaks(a.id)))
        .then((peaks) => ctx.scene.patchMeta(it.id, { peaks }))
        .catch(() => {});
  }

  update(it: Item) {
    const changed = it.peaks !== this.it.peaks;
    super.update(it);
    if (changed) this.draw();
  }

  private draw() {
    this.wave.replaceChildren(
      ...(this.it.peaks ?? []).slice(0, PEAKS).map((p) => h('i', { style: `height:${Math.max(4, Number(p) * 100)}%` })),
    );
  }

  activate() {
    const a = assets.get(this.it.asset);
    if (!a || a.missing) return false;
    const el = h('audio', { class: 'live' });
    el.controls = true;
    el.autoplay = true;
    el.onerror = () => {
      if (this.audio !== el) return;
      toast(t('playFailed'), 'error');
      this.ctx.deactivate(this.it.id);
    };
    el.src = assets.url(a.id);
    this.audio = el;
    this.wave.hidden = true;
    this.body.append(el);
    return true;
  }

  deactivate() {
    this.wave.hidden = false;
    const el = this.audio;
    this.audio = null;
    if (!el) return;
    el.pause();
    el.removeAttribute('src');
    el.load();
    el.remove();
  }
}
