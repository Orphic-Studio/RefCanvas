// Turning an item into a sheet of all its pages, and back.
import { assets } from '../api';
import type { Renderer } from '../canvas/render';
import type { Scene } from '../canvas/scene';
import { freeSpot, GAP, pageAt, sheetOf, sheetSize } from '../canvas/sheet';
import { fitRect, intersects, visibleRect } from '../canvas/viewport';
import { MAX_PAGES, type Asset, type Item, type Rect } from '../types';

/** Files the app can turn into pages: see src-tauri/src/pages.rs. */
const PAGED = /^(docx?|docm|dotx?|rtf|odt|pptx?|pptm|ppsx?|odp|xlsx?|xlsm|xlsb|ods|vsdx?|tiff?|ai)$/;

export function canSpread(it: Item): boolean {
  const a = assets.get(it.asset);
  if (!a || a.missing || it.spread || it.locked || it.kind === 'link') return false;
  return it.kind === 'pdf' ? it.pages !== 1 : PAGED.test(a.ext);
}

export interface Measured {
  pages: number;
  /** Width over height of most pages, and of the first one. */
  cell: number;
  first: number;
}

/** Count the pages and find their usual shape, looking at a sample of them. */
export async function measure(id: string): Promise<Measured> {
  const { openPdf } = await import('./pdfdoc');
  const doc = await openPdf(id);
  try {
    const pages = Math.min(doc.numPages, MAX_PAGES);
    const step = Math.max(1, pages / 24);
    const ratios: number[] = [];
    for (let i = 0; i < pages; i += step) {
      const v = (await doc.getPage(Math.floor(i) + 1)).getViewport({ scale: 1 });
      ratios.push(Math.min(20, Math.max(0.05, v.width / v.height)));
    }
    const first = ratios[0];
    return { pages, first, cell: ratios.sort((a, b) => a - b)[ratios.length >> 1] };
  } finally {
    void doc.loadingTask.destroy();
  }
}

/** Show all pages. The first page keeps its place and size, and the sheet makes way for what is around it. */
export function expand(scene: Scene, id: string, m: Measured, pdf?: Asset) {
  const it = scene.get(id);
  if (!it || it.spread) return;
  let box: Rect = { x: it.x, y: it.y, w: it.w, h: it.h };
  if (!it.fitted) {
    // Still the placeholder's shape: do what the view does once it knows the real one.
    const w = Math.min(it.w, it.h * m.first);
    box = { x: it.x + (it.w - w) / 2, y: it.y + (it.h - w / m.first) / 2, w, h: w / m.first };
    scene.patchMeta(id, { ...box, fitted: true });
  }
  // The card of an ordinary file is smaller than a readable page.
  const cw = it.kind === 'file' ? Math.max(360, box.w) : m.first >= m.cell ? box.w : box.h * m.cell;
  const size = sheetSize(m.pages, m.cell, cw);
  // Things lying on the item, such as notes, stay on its first page.
  const own = scene.query(it);
  const spot = freeSpot({ x: box.x - cw * GAP, y: box.y - cw * GAP, ...size }, (r) =>
    [...scene.query(r)].filter((o) => !own.has(o)).map((o) => scene.get(o)!));
  scene.patch(id, {
    ...spot, pages: m.pages, pdf: pdf?.id,
    spread: { cell: m.cell, ...box, ax: spot.x, ay: spot.y, cw },
  });
}

/** Back to a single box: where it was, or in place if the sheet has been moved. */
export function collapse(scene: Scene, id: string) {
  const it = scene.get(id);
  const s = it?.spread;
  if (!s) return;
  const k = sheetOf(it).cw / s.cw;
  const still = Math.abs(it.x - s.ax) < 0.5 && Math.abs(it.y - s.ay) < 0.5;
  scene.patch(id, { x: still ? s.x : it.x, y: still ? s.y : it.y, w: s.w * k, h: s.h * k, spread: undefined, pdf: undefined });
}

/** Bring items into view after they changed shape, unless they are already there. */
export function reveal(r: Renderer, scene: Scene, ids: string[], opened: boolean) {
  const b = scene.bounds(ids);
  if (b && (opened || !intersects(b, visibleRect(r.view, r.width, r.height, -40)))) r.fit(ids);
}

/** Zoom to the page under a point on the canvas, or to the whole sheet. */
export function flyToPage(r: Renderer, it: Item, at: { x: number; y: number } | null) {
  const page = at && pageAt(it, at);
  r.flyTo(fitRect(page ?? it, r.width, r.height, Math.min(40, r.width * 0.05), page ? 8 : 1));
}
