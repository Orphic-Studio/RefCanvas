import type { Item, Rect } from '../types';
import { HANDLE, type Renderer } from './render';
import type { Scene } from './scene';
import { toWorld } from './viewport';

export interface Hooks {
  open(id: string): void;
  menu(x: number, y: number, id: string | null): void;
}

const DRAG_START = 4;
const MIN_SIZE = 24;
const KEEPS_RATIO = new Set(['image', 'video', 'pdf']);

type Gesture =
  | { type: 'pan'; button: number; sx: number; sy: number; moved: boolean; hit: string | null }
  | { type: 'move'; sx: number; sy: number; moved: boolean; hit: string; start: Item[] }
  | { type: 'marquee'; sx: number; sy: number; keep: string[] }
  | { type: 'resize'; ax: number; ay: number; dx: number; dy: number; box: Rect; start: Item[] };

/** Zoom factor for a wheel event. Pinch gestures arrive as ctrl+wheel with much smaller deltas. */
export function wheelFactor(e: WheelEvent, page: number): number {
  const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? page : 1;
  const d = Math.max(-240, Math.min(240, e.deltaY * unit));
  return Math.exp(-d * (e.ctrlKey && Math.abs(d) < 40 ? 0.01 : 0.0022));
}

export const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/** Scale items by (kx, ky) around the fixed point (ax, ay). */
export function resizeItems(start: Item[], ax: number, ay: number, kx: number, ky: number): Item[] {
  return start.map((it) => {
    const x = ax + (it.x - ax) * kx;
    const y = ay + (it.y - ay) * ky;
    const out: Item = { ...it, x, y, w: it.w * kx, h: it.h * ky };
    // Text grows with a group, but reflows when a single note is resized.
    if (it.kind === 'note' && start.length > 1) out.fontSize = (it.fontSize ?? 18) * kx;
    return out;
  });
}

export class Interaction {
  /** Last pointer position, for keyboard-driven placement. */
  pointer = { x: 0, y: 0, inside: false };
  private g: Gesture | null = null;
  private space = false;
  private pressed: string | null = null;

  constructor(private stage: HTMLElement, private r: Renderer, private scene: Scene, private hooks: Hooks) {
    stage.addEventListener('pointerdown', (e) => this.down(e));
    stage.addEventListener('pointermove', (e) => this.move(e));
    stage.addEventListener('pointerup', (e) => this.up(e));
    stage.addEventListener('lostpointercapture', () => this.cancel());
    stage.addEventListener('pointerleave', () => (this.pointer.inside = false));
    // Pointer capture makes the stage the target of click events, so use what was pressed.
    stage.addEventListener('dblclick', () => {
      const id = this.pressed;
      if (id && id !== this.r.active) this.hooks.open(id);
    });
    stage.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    window.addEventListener('contextmenu', (e) => {
      if (!isTyping(e.target)) e.preventDefault();
    });
    // The middle button would otherwise start the browser's autoscroll.
    stage.addEventListener('mousedown', (e) => {
      if (e.button === 1) e.preventDefault();
    });
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' || isTyping(e.target) || (e.target instanceof Element && e.target.closest('button, .live'))) return;
      e.preventDefault();
      this.space = true;
      this.stage.classList.add('can-pan');
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') this.releaseSpace();
    });
    window.addEventListener('blur', () => this.releaseSpace());
  }

  get busy() {
    return this.g !== null;
  }

  private releaseSpace() {
    this.space = false;
    this.stage.classList.remove('can-pan');
  }

  private itemAt(e: MouseEvent): string | null {
    return (e.target as Element).closest<HTMLElement>('.item')?.dataset.id ?? null;
  }

  private local(e: MouseEvent) {
    const b = this.stage.getBoundingClientRect();
    return { x: e.clientX - b.left, y: e.clientY - b.top };
  }

  private down(e: PointerEvent) {
    if (this.g) return;
    const inLive = (e.target as Element).closest('.live');
    if (inLive && e.button === 0) return;
    const p = this.local(e);
    const hit = this.itemAt(e);
    this.pressed = hit;
    if (hit !== this.r.active) this.r.deactivate();
    // Leave whatever field had the focus, so shortcuts work again.
    if (document.activeElement instanceof HTMLElement && !inLive) document.activeElement.blur();

    if (e.button === 1 || e.button === 2 || (e.button === 0 && this.space)) {
      this.g = { type: 'pan', button: e.button, sx: p.x, sy: p.y, moved: false, hit };
    } else if (e.button === 0) {
      const handle = this.handleAt(p.x, p.y);
      if (handle) this.g = handle;
      else if (hit) {
        const add = e.shiftKey || e.ctrlKey;
        if (add) this.scene.toggle(hit);
        else if (!this.scene.selection.has(hit)) this.scene.select([hit]);
        this.r.request();
        this.g = { type: 'move', sx: p.x, sy: p.y, moved: add, hit, start: add ? [] : this.scene.selected().filter((i) => !i.locked) };
      } else {
        const keep = e.shiftKey || e.ctrlKey ? [...this.scene.selection] : [];
        this.scene.select(keep);
        this.g = { type: 'marquee', sx: p.x, sy: p.y, keep };
      }
    }
    if (this.g) this.stage.setPointerCapture(e.pointerId);
    this.r.request();
  }

  private move(e: PointerEvent) {
    const p = this.local(e);
    const prev = this.pointer;
    this.pointer = { ...p, inside: true };
    const g = this.g;
    if (!g) {
      const h = this.space ? null : this.handleAt(p.x, p.y);
      this.stage.style.cursor = h ? (h.dx * h.dy > 0 ? 'nwse-resize' : 'nesw-resize') : '';
      return;
    }
    const z = this.r.view.z;
    switch (g.type) {
      case 'pan':
        if (!g.moved && Math.hypot(p.x - g.sx, p.y - g.sy) < DRAG_START) {
          this.pointer = { ...prev };
          return;
        }
        g.moved = true;
        this.stage.classList.add('panning');
        this.r.panBy(p.x - prev.x, p.y - prev.y);
        break;
      case 'move': {
        if (!g.start.length) return;
        if (!g.moved) {
          if (Math.hypot(p.x - g.sx, p.y - g.sy) < DRAG_START) return;
          g.moved = true;
          this.scene.begin();
        }
        let dx = (p.x - g.sx) / z;
        let dy = (p.y - g.sy) / z;
        if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
        for (const it of g.start) this.scene.set({ ...this.scene.get(it.id)!, x: it.x + dx, y: it.y + dy });
        break;
      }
      case 'marquee': {
        const m = { x: Math.min(g.sx, p.x), y: Math.min(g.sy, p.y), w: Math.abs(p.x - g.sx), h: Math.abs(p.y - g.sy) };
        this.r.marquee = m;
        const w = toWorld(this.r.view, m.x, m.y);
        const ids = [...this.scene.query({ ...w, w: m.w / z, h: m.h / z })].filter((id) => !this.scene.get(id)!.locked);
        this.scene.select([...g.keep, ...ids]);
        this.r.request();
        break;
      }
      case 'resize': {
        this.scene.begin();
        const w = toWorld(this.r.view, p.x, p.y);
        const min = Math.min(...g.start.map((i) => Math.min(i.w, i.h)));
        const floor = Math.min(1, MIN_SIZE / min);
        let kx = Math.max(floor, ((w.x - g.ax) * g.dx) / g.box.w);
        let ky = Math.max(floor, ((w.y - g.ay) * g.dy) / g.box.h);
        const ratio = g.start.length > 1 || !!g.start[0].spread || KEEPS_RATIO.has(g.start[0].kind);
        if (ratio !== e.shiftKey || g.start.length > 1) kx = ky = Math.max(kx, ky);
        for (const it of resizeItems(g.start, g.ax, g.ay, kx, ky))
          this.scene.set({ ...this.scene.get(it.id)!, x: it.x, y: it.y, w: it.w, h: it.h, fontSize: it.fontSize });
        break;
      }
    }
  }

  private up(e: PointerEvent) {
    const g = this.g;
    if (!g) return;
    this.finish();
    this.stage.releasePointerCapture(e.pointerId);
    if (g.type === 'pan' && g.button === 2 && !g.moved) {
      if (g.hit && !this.scene.selection.has(g.hit)) this.scene.select([g.hit]);
      else if (!g.hit) this.scene.select([]);
      this.r.request();
      this.hooks.menu(e.clientX, e.clientY, g.hit);
    } else if (g.type === 'move' && !g.moved && this.scene.selection.size > 1) {
      this.scene.select([g.hit]);
      this.r.request();
    }
  }

  private finish() {
    this.g = null;
    this.r.marquee = null;
    this.stage.classList.remove('panning');
    this.scene.commit();
    this.r.request();
  }

  private cancel() {
    if (this.g) this.finish();
  }

  /** Abort the gesture in progress and put things back. */
  abort(): boolean {
    if (!this.g) return false;
    this.scene.rollback();
    this.finish();
    return true;
  }

  private wheel(e: WheelEvent) {
    // An open viewer scrolls its own content; Ctrl still zooms the canvas.
    if (!e.ctrlKey && (e.target as Element).closest('.live')) return;
    e.preventDefault();
    if (this.g && this.g.type !== 'pan') return;
    if (e.shiftKey && !e.ctrlKey) return this.r.panBy(-(e.deltaX || e.deltaY) * (e.deltaMode === 1 ? 33 : 1), 0);
    const p = this.local(e);
    this.r.zoomBy(wheelFactor(e, this.r.height), p.x, p.y);
  }

  private handleAt(x: number, y: number): Extract<Gesture, { type: 'resize' }> | null {
    const b = this.r.handleBox();
    if (!b) return null;
    const reach = HANDLE;
    for (const [hx, hy, dx, dy] of [
      [b.x + b.w, b.y + b.h, 1, 1], [b.x, b.y, -1, -1], [b.x + b.w, b.y, 1, -1], [b.x, b.y + b.h, -1, 1],
    ]) {
      if (Math.abs(x - hx) > reach || Math.abs(y - hy) > reach) continue;
      const start = this.scene.selected().filter((i) => !i.locked);
      const box = this.scene.bounds(start.map((i) => i.id))!;
      return { type: 'resize', dx, dy, ax: dx > 0 ? box.x : box.x + box.w, ay: dy > 0 ? box.y : box.y + box.h, box, start };
    }
    return null;
  }
}
