import type { Rect, View } from '../types';

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 16;

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** screen = world * z + offset */
export const toWorld = (v: View, sx: number, sy: number) => ({ x: (sx - v.x) / v.z, y: (sy - v.y) / v.z });
export const toScreen = (v: View, wx: number, wy: number) => ({ x: wx * v.z + v.x, y: wy * v.z + v.y });

/** Zoom to `z` while keeping the world point under (sx, sy) fixed. */
export function zoomAt(v: View, sx: number, sy: number, z: number): View {
  const nz = clampZoom(z);
  const k = nz / v.z;
  return { x: sx - (sx - v.x) * k, y: sy - (sy - v.y) * k, z: nz };
}

export function visibleRect(v: View, width: number, height: number, margin = 0): Rect {
  const m = margin / v.z;
  return { x: -v.x / v.z - m, y: -v.y / v.z - m, w: width / v.z + 2 * m, h: height / v.z + 2 * m };
}

export function fitRect(r: Rect, width: number, height: number, padding = 60, maxZoom = 1): View {
  const z = clampZoom(
    Math.min(maxZoom, (width - padding * 2) / Math.max(r.w, 1), (height - padding * 2) / Math.max(r.h, 1)),
  );
  return { x: width / 2 - (r.x + r.w / 2) * z, y: height / 2 - (r.y + r.h / 2) * z, z };
}

export const intersects = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

export function unionRect(rects: Iterable<Rect>): Rect | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
