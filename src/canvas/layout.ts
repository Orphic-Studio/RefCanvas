export interface Size {
  w: number;
  h: number;
}

/**
 * Flow boxes into rows of roughly square overall shape, returning top-left offsets
 * and the total size.
 */
export function packRows(sizes: Size[], gap = 24): { pos: { x: number; y: number }[]; w: number; h: number } {
  const area = sizes.reduce((a, s) => a + (s.w + gap) * (s.h + gap), 0);
  const widest = sizes.reduce((a, s) => Math.max(a, s.w), 0);
  const limit = Math.max(widest, Math.sqrt(area) * 1.25);
  const pos: { x: number; y: number }[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  let w = 0;
  for (const s of sizes) {
    if (x > 0 && x + s.w > limit) {
      y += rowH + gap;
      x = 0;
      rowH = 0;
    }
    pos.push({ x, y });
    w = Math.max(w, x + s.w);
    x += s.w + gap;
    rowH = Math.max(rowH, s.h);
  }
  return { pos, w, h: y + rowH };
}

/** Scale a natural size down (never up) so its longer side is at most `max`. */
export function fitSize(w: number, h: number, max: number): Size {
  const k = Math.min(1, max / Math.max(w, h, 1));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}
