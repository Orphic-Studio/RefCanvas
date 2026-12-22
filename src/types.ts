export type AssetKind = 'image' | 'pdf' | 'video' | 'audio' | 'text' | 'file';
export type ItemKind = AssetKind | 'link' | 'note';

/** A file known to the Rust side, either linked on disk or embedded in the canvas. */
export interface Asset {
  id: string;
  name: string;
  ext: string;
  kind: AssetKind;
  mime: string;
  size: number;
  embedded: boolean;
  missing: boolean;
  path?: string | null;
  width?: number | null;
  height?: number | null;
}

/** More pages than this are left out of a sheet. */
export const MAX_PAGES = 3000;

export interface Spread {
  /** Width over height of the cell for one page. */
  cell: number;
  /** The single box to go back to. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Where the sheet was put, and how wide its cells were then. */
  ax: number;
  ay: number;
  cw: number;
}

/** Items are treated as immutable: every change replaces the object. */
export interface Item {
  id: string;
  kind: ItemKind;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  locked?: boolean;
  asset?: string;
  // link
  url?: string;
  title?: string;
  desc?: string;
  site?: string;
  icon?: string;
  // note
  text?: string;
  color?: string;
  fontSize?: number;
  // cached facts about the content
  /** The box already matches the content's real proportions. */
  fitted?: boolean;
  pages?: number;
  /** Shown as a sheet of all its pages. */
  spread?: Spread;
  /** PDF asset the pages come from, when the item's own file is not one. */
  pdf?: string;
  peaks?: number[];
}

export interface View {
  x: number;
  y: number;
  z: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CanvasFile {
  version: 1;
  view: View;
  items: Item[];
}

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

/** Accept only types that cannot run as a page if a blob of them is ever opened directly. */
export function classifyMime(mime: unknown): string {
  return typeof mime === 'string' && /^(image|video|audio)\/[\w.+-]+$|^application\/pdf$|^text\/plain$|^inode\/directory$/.test(mime)
    ? mime
    : 'application/octet-stream';
}
