import { invoke } from '@tauri-apps/api/core';
import type { Asset, Item, View } from './types';

export interface LinkMeta {
  url: string;
  title: string;
  desc: string;
  site: string;
  image: Asset | null;
  icon: Asset | null;
  file: Asset | null;
}

export interface Opened {
  path: string;
  view: View | null;
  items: Item[];
  assets: Asset[];
  hosts: string[];
}

export const api = {
  addPaths: (paths: string[], embed: boolean) => invoke<(Asset | null)[]>('add_paths', { paths, embed }),
  addBytes: (name: string, mime: string, bytes: ArrayBuffer) =>
    invoke<Asset>('add_bytes', new Uint8Array(bytes), {
      headers: { 'x-name': encodeURIComponent(name), 'x-mime': encodeURIComponent(mime) },
    }),
  putThumb: (id: string, bytes: ArrayBuffer) => invoke<void>('put_thumb', new Uint8Array(bytes), { headers: { 'x-id': id } }),
  embed: (id: string) => invoke<Asset>('embed_asset', { id }),
  unembed: (id: string, exportTo: string | null) => invoke<Asset>('unembed_asset', { id, exportTo }),
  relink: (id: string, path: string) => invoke<Asset>('relink_asset', { id, path }),
  exportAsset: (id: string, path: string) => invoke<void>('export_asset', { id, path }),
  openAsset: (id: string, confirmed: boolean) => invoke<void>('open_asset', { id, confirmed }),
  reveal: (id: string) => invoke<void>('reveal_asset', { id }),
  openExternal: (url: string) => invoke<void>('open_external', { url }),
  openLive: (url: string, title: string) => invoke<void>('open_live', { url, title }),
  fetchLink: (url: string) => invoke<LinkMeta>('fetch_link', { url }),
  open: (path: string) => invoke<Opened>('open_document', { path }),
  /** The extension of `path` decides the format. With `copy` the open canvas stays where it is. */
  save: (path: string, view: View, items: Item[], copy = false) =>
    invoke<{ path: string; unreadable: string[] }>('save_document', { path, view, items, copy }),
  isCanvas: (path: string) => invoke<boolean>('is_canvas', { path }),
  newDoc: () => invoke<void>('new_document'),
  trustHosts: (hosts: string[]) => invoke<Asset[]>('trust_hosts', { hosts }),
  /** A PDF with the pages of an Office, TIFF or Illustrator file. */
  pagesOf: (id: string) => invoke<Asset>('pages_of', { id }),
  assetInfo: (id: string) => invoke<Asset | null>('asset_info', { id }),
  startupFile: () => invoke<string | null>('startup_file'),
};

const BASE = 'http://refasset.localhost/';

/** Assets known to this session, mirrored from the Rust registry. */
class Assets {
  private map = new Map<string, Asset>();
  private rev = new Map<string, number>();

  get(id: string | undefined) {
    return id ? this.map.get(id) : undefined;
  }
  put(a: Asset) {
    this.map.set(a.id, a);
    return a;
  }
  /** Replace after the content changed, so cached URLs are not reused. */
  replace(a: Asset) {
    this.bump(a.id);
    return this.put(a);
  }
  bump(id: string) {
    this.rev.set(id, (this.rev.get(id) ?? 0) + 1);
  }
  reset(list: Asset[] = []) {
    this.map.clear();
    for (const a of list) this.put(a);
  }
  all() {
    return [...this.map.values()];
  }
  url(id: string) {
    return `${BASE}asset/${id}?${this.rev.get(id) ?? 0}`;
  }
  thumb(id: string) {
    return `${BASE}thumb/${id}?${this.rev.get(id) ?? 0}`;
  }
}

// The browser viewer replaces this module with viewer/api.ts; what the item views use
// (assets, api.putThumb, readRange, readAll, readHead) must exist in both.
export const assets = new Assets();

/** Read part of an asset. `end` is exclusive. */
export async function readRange(id: string, start: number, end: number, signal?: AbortSignal): Promise<ArrayBuffer> {
  const r = await fetch(assets.url(id), { headers: { Range: `bytes=${start}-${end - 1}` }, signal });
  if (r.status === 416) return new ArrayBuffer(0); // empty file
  if (!r.ok) throw new Error(`asset ${r.status}`);
  return r.arrayBuffer();
}

export async function readAll(id: string): Promise<ArrayBuffer> {
  const r = await fetch(assets.url(id));
  if (!r.ok) throw new Error(`asset ${r.status}`);
  return r.arrayBuffer();
}

/** The first bytes and the size on disk now, which may differ from when the file was added. */
export async function readHead(id: string, length: number): Promise<{ bytes: ArrayBuffer; total: number }> {
  const r = await fetch(assets.url(id), { headers: { Range: `bytes=0-${length - 1}` } });
  const total = Number(/\/(\d+)$/.exec(r.headers.get('content-range') ?? '')?.[1]);
  if (!r.ok || !total) throw new Error('asset unavailable');
  return { bytes: await r.arrayBuffer(), total };
}
