import { viewKind, type ItemView, type ViewCtx } from '../items/base';
import { FileView, LinkView, NoteView, TextView } from '../items/cards';
import { AudioView, ImageView, VideoView } from '../items/media';
import { PdfView } from '../items/pdf';
import { SheetView } from '../items/sheet';
import type { Item, Rect, View } from '../types';
import type { Scene } from './scene';
import { clampZoom, fitRect, toScreen, visibleRect, zoomAt } from './viewport';

const VIEWS: Record<ReturnType<typeof viewKind>, new (it: Item, ctx: ViewCtx) => ItemView> = {
  image: ImageView, video: VideoView, audio: AudioView, pdf: PdfView, text: TextView, file: FileView, link: LinkView, note: NoteView,
  sheet: SheetView,
};

/** Items this far outside the window (screen px) are kept mounted, so panning shows no gaps. */
const MARGIN = 250;
const MOUNTS_PER_FRAME = 30;
const SETTLE_MS = 140;
const ACCENT = '#f0824a';
export const HANDLE = 9;

const reduced = matchMedia('(prefers-reduced-motion: reduce)');

export class Renderer {
  view: View = { x: 0, y: 0, z: 1 };
  width = 1;
  height = 1;
  marquee: Rect | null = null;
  active: string | null = null;
  onView: () => void = () => {};

  private views = new Map<string, ItemView>();
  private dirty = new Set<string>();
  private raf = 0;
  private last = 0;
  private viewChanged = true;
  private cull = true;
  private settle = 0;
  private anim: ((dt: number) => boolean) | null = null;
  private zoomTarget = 0;
  private g: CanvasRenderingContext2D;

  constructor(
    private stage: HTMLElement,
    private world: HTMLElement,
    private overlay: HTMLCanvasElement,
    private scene: Scene,
    private ctx: ViewCtx,
  ) {
    this.g = overlay.getContext('2d')!;
    scene.onItem = (id) => {
      this.dirty.add(id);
      this.cull = true;
      this.request();
    };
    new ResizeObserver(() => this.resize()).observe(stage);
    this.resize();
  }

  private resize() {
    this.width = this.stage.clientWidth;
    this.height = this.stage.clientHeight;
    this.overlay.width = Math.round(this.width * devicePixelRatio);
    this.overlay.height = Math.round(this.height * devicePixelRatio);
    this.viewChanged = true;
    this.request();
  }

  request() {
    if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  // ---- camera ----

  setView(v: View) {
    this.anim = null;
    this.zoomTarget = 0;
    this.apply(v);
  }

  private apply(v: View) {
    this.view = v;
    this.viewChanged = true;
    this.request();
  }

  panBy(dx: number, dy: number) {
    this.setView({ ...this.view, x: this.view.x + dx, y: this.view.y + dy });
  }

  /** Zoom by a factor around a screen point, easing towards the accumulated target. */
  zoomBy(factor: number, sx: number, sy: number) {
    const target = clampZoom((this.zoomTarget || this.view.z) * factor);
    if (reduced.matches) return this.setView(zoomAt(this.view, sx, sy, target));
    this.zoomTarget = target;
    this.anim = (dt) => {
      const left = Math.log(target / this.view.z);
      const done = Math.abs(left) < 0.003;
      this.apply(zoomAt(this.view, sx, sy, done ? target : this.view.z * Math.exp(left * (1 - Math.exp(-dt / 45)))));
      if (done) this.zoomTarget = 0;
      return !done;
    };
    this.request();
  }

  /** Fly to a view: the center and the zoom level move together. */
  flyTo(to: View) {
    if (reduced.matches) return this.setView(to);
    const from = this.view;
    const { width: w, height: h } = this;
    const center = (v: View) => ({ x: (w / 2 - v.x) / v.z, y: (h / 2 - v.y) / v.z });
    const [a, b] = [center(from), center(to)];
    this.zoomTarget = 0;
    let time = 0;
    this.anim = (dt) => {
      time = Math.min(1, time + dt / 240);
      const k = 1 - (1 - time) ** 3;
      const z = from.z * (to.z / from.z) ** k;
      // Pan in proportion to how the scale has changed, which keeps the motion straight on screen.
      const s = Math.abs(to.z - from.z) < 1e-6 ? k : (1 / z - 1 / from.z) / (1 / to.z - 1 / from.z);
      const c = { x: a.x + (b.x - a.x) * s, y: a.y + (b.y - a.y) * s };
      this.apply(time === 1 ? to : { x: w / 2 - c.x * z, y: h / 2 - c.y * z, z });
      return time < 1;
    };
    this.request();
  }

  fit(ids?: Iterable<string>, maxZoom = 1) {
    const r = this.scene.bounds(ids);
    if (r) this.flyTo(fitRect(r, this.width, this.height, 70, maxZoom));
  }

  get moving() {
    return this.anim !== null;
  }

  // ---- views ----

  /** Rebuild views, e.g. after their file or the language changed. */
  remount(match: (it: Item) => boolean) {
    for (const [id] of this.views) {
      const it = this.scene.get(id);
      if (it && match(it)) this.unmount(id);
    }
    this.cull = true;
    this.request();
  }

  redrawLink(id: string) {
    const v = this.views.get(id);
    if (v instanceof LinkView) v.draw();
  }

  activate(id: string): boolean {
    if (this.active === id) return true;
    this.deactivate();
    if (!this.views.has(id)) {
      const it = this.scene.get(id);
      if (!it) return false;
      this.mount(it);
    }
    const v = this.views.get(id)!;
    this.active = id;
    if (!v.activate()) {
      this.active = null;
      return false;
    }
    v.el.classList.add('active');
    this.scheduleSettle();
    this.request();
    return true;
  }

  deactivate() {
    const id = this.active;
    if (!id) return;
    this.active = null;
    const v = this.views.get(id);
    v?.el.classList.remove('active');
    v?.deactivate();
    this.request();
  }

  private mount(it: Item) {
    const v = new VIEWS[viewKind(it)](it, this.ctx);
    this.views.set(it.id, v);
    this.position(v.el, it);
    this.world.append(v.el);
  }

  private unmount(id: string) {
    if (this.active === id) this.deactivate();
    const v = this.views.get(id);
    if (!v) return;
    this.views.delete(id);
    v.destroy();
    v.el.remove();
  }

  private position(el: HTMLElement, it: Item) {
    const s = el.style;
    s.transform = `translate(${it.x}px,${it.y}px)`;
    s.width = it.w + 'px';
    s.height = it.h + 'px';
    s.zIndex = String(it.z);
  }

  // ---- frame ----

  private frame(now: number) {
    this.raf = 0;
    const dt = Math.min(50, now - this.last || 16);
    this.last = now;
    if (this.anim && !this.anim(dt)) this.anim = null;

    if (this.viewChanged) {
      const { x, y, z } = this.view;
      this.world.style.transform = `translate3d(${x}px,${y}px,0) scale(${z})`;
      // One layer while moving; text and images are redrawn sharp once it stops.
      this.world.style.willChange = 'transform';
      this.drawBackdrop();
      this.cull = true;
      this.scheduleSettle();
      this.onView();
    }

    for (const id of this.dirty) {
      const v = this.views.get(id);
      if (!v) continue;
      const it = this.scene.get(id);
      if (!it || viewKind(it) !== v.kind) this.unmount(id);
      else {
        this.position(v.el, it);
        v.update(it);
      }
    }
    if (this.dirty.size) this.scheduleSettle();
    this.dirty.clear();

    if (this.cull) {
      this.cull = false;
      const near = this.scene.query(visibleRect(this.view, this.width, this.height, MARGIN));
      for (const id of this.views.keys()) if (!near.has(id)) this.unmount(id);
      let budget = MOUNTS_PER_FRAME;
      for (const id of near) {
        if (this.views.has(id)) continue;
        if (budget-- <= 0) {
          this.cull = true;
          break;
        }
        this.mount(this.scene.get(id)!);
      }
      if (budget < MOUNTS_PER_FRAME) this.scheduleSettle();
    }

    this.viewChanged = false;
    this.drawOverlay();
    if (this.anim || this.cull) this.request();
  }

  private scheduleSettle() {
    clearTimeout(this.settle);
    this.settle = window.setTimeout(() => {
      this.world.style.willChange = '';
      const k = this.view.z * devicePixelRatio;
      const screen = visibleRect(this.view, this.width, this.height);
      for (const id of this.scene.query(screen)) {
        const it = this.scene.get(id)!;
        this.views.get(id)?.lod(Math.max(it.w, it.h) * k);
      }
    }, SETTLE_MS);
  }

  private drawBackdrop() {
    const { x, y, z } = this.view;
    // Keep dots 24-96 px apart at any zoom.
    let step = 32 * z;
    while (step < 24) step *= 4;
    while (step > 96) step /= 4;
    const s = this.stage.style;
    s.backgroundSize = `${step}px ${step}px`;
    s.backgroundPosition = `${x % step}px ${y % step}px`;
  }

  private drawOverlay() {
    const { g } = this;
    const d = devicePixelRatio;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, this.width, this.height);
    g.strokeStyle = ACCENT;
    g.lineWidth = 1.5;
    for (const it of this.scene.selected()) {
      const p = toScreen(this.view, it.x, it.y);
      const [w, h] = [it.w * this.view.z, it.h * this.view.z];
      if (p.x > this.width || p.y > this.height || p.x + w < 0 || p.y + h < 0) continue;
      g.setLineDash(it.locked ? [4, 4] : []);
      g.strokeRect(p.x - 1, p.y - 1, w + 2, h + 2);
    }
    g.setLineDash([]);
    if (this.marquee) {
      const m = this.marquee;
      g.fillStyle = 'rgba(240,130,74,.12)';
      g.lineWidth = 1;
      g.fillRect(m.x, m.y, m.w, m.h);
      g.strokeRect(m.x, m.y, m.w, m.h);
      return;
    }
    const b = this.handleBox();
    if (!b) return;
    if (this.scene.selection.size > 1) {
      g.lineWidth = 1;
      g.strokeRect(b.x - 1, b.y - 1, b.w + 2, b.h + 2);
    }
    g.fillStyle = '#17191c';
    g.lineWidth = 1.5;
    for (const [cx, cy] of [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]]) {
      g.beginPath();
      g.rect(cx - HANDLE / 2, cy - HANDLE / 2, HANDLE, HANDLE);
      g.fill();
      g.stroke();
    }
  }

  /** Screen rect carrying the resize handles, if the selection can be resized. */
  handleBox(): Rect | null {
    if (this.active || !this.scene.selection.size) return null;
    const free = this.scene.selected().filter((i) => !i.locked);
    const r = this.scene.bounds(free.map((i) => i.id));
    if (!r) return null;
    const p = toScreen(this.view, r.x, r.y);
    return { x: p.x, y: p.y, w: r.w * this.view.z, h: r.h * this.view.z };
  }

  get mounted() {
    return this.views.size;
  }
}
