// Stands in for src/api.ts in a canvas saved as a web page: files come from the page itself.
import { classifyMime, type Asset } from '../types';

/** Elements written by webpage.rs. An element without a name continues the one before it. */
const parts = new Map<string, Element[]>();
const blobs = new Map<string, Blob>();

export function indexPage() {
  let list: Element[] = [];
  for (const el of document.querySelectorAll('refcanvas-data')) {
    const name = el.getAttribute('data-n');
    if (name) parts.set(name, (list = []));
    list.push(el);
  }
}

const decode: (s: string) => Uint8Array<ArrayBuffer> =
  'fromBase64' in Uint8Array
    ? (Uint8Array as unknown as { fromBase64(s: string): Uint8Array<ArrayBuffer> }).fromBase64.bind(Uint8Array)
    : (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const has = (name: string) => parts.has(name) || blobs.has(name);

/** Decode a stored file on first use; its text is dropped from the page to free the memory. */
export function blob(name: string, type = ''): Blob | null {
  const known = blobs.get(name);
  if (known) return known;
  const els = parts.get(name);
  if (!els) return null;
  const b = new Blob(els.map((e) => decode(e.textContent!)), { type });
  for (const e of els) e.remove();
  parts.delete(name);
  blobs.set(name, b);
  return b;
}

const thumbName = (id: string) => 'thumbs/' + id;

class Assets {
  private map = new Map<string, Asset>();
  private urls = new Map<string, string>();

  get(id: string | undefined) {
    return id ? this.map.get(id) : undefined;
  }
  reset(list: Asset[]) {
    for (const a of list) this.map.set(a.id, a);
  }
  bump(id: string) {
    this.urls.delete(thumbName(id));
  }
  url(id: string) {
    return this.link('assets/' + id, this.map.get(id)?.mime);
  }
  thumb(id: string) {
    return this.link(thumbName(id), 'image/jpeg');
  }
  private link(name: string, type?: string) {
    let u = this.urls.get(name);
    if (!u) {
      const b = blob(name, type);
      // An address that fails to load, which the views handle like any missing picture.
      u = b ? URL.createObjectURL(b) : 'data:,';
      this.urls.set(name, u);
    }
    return u;
  }
}

export const assets = new Assets();

export const api = {
  async putThumb(id: string, bytes: ArrayBuffer) {
    blobs.set(thumbName(id), new Blob([bytes], { type: 'image/jpeg' }));
  },
};

function need(id: string): Blob {
  const b = blob('assets/' + id, assets.get(id)?.mime);
  if (!b) throw new Error('missing');
  return b;
}

export async function readRange(id: string, start: number, end: number): Promise<ArrayBuffer> {
  return need(id).slice(start, end).arrayBuffer();
}
export async function readAll(id: string): Promise<ArrayBuffer> {
  return need(id).arrayBuffer();
}
export async function readHead(id: string, length: number) {
  const b = need(id);
  return { bytes: await b.slice(0, length).arrayBuffer(), total: b.size };
}

/** Load the canvas description and register its assets. */
export async function readCanvas(): Promise<{ items: unknown }> {
  const text = await blob('canvas.json')!.text();
  const c = JSON.parse(text) as { items: unknown; assets?: (Partial<Asset> & { id: string; dir?: boolean })[] };
  assets.reset(
    (c.assets ?? []).map((a) => {
      const name = String(a.name ?? '');
      const dot = name.lastIndexOf('.');
      return {
        id: String(a.id), name, ext: dot > 0 && !a.dir ? name.slice(dot + 1).toLowerCase() : '',
        kind: a.kind ?? 'file', mime: classifyMime(a.mime), size: Number(a.size) || 0,
        embedded: true, missing: !a.dir && !has('assets/' + a.id), width: a.width, height: a.height,
      };
    }),
  );
  return c;
}
