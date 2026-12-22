// Stands in for src/items/pdfengine.ts: pdf.js is unpacked from the page, where
// scripts/build-viewer.mjs packed it and webpage.rs added it.
import type { PdfEngine } from '../items/pdfengine';
import { blob } from './api';

let engine: Promise<PdfEngine> | null = null;

export const pdfEngine = (): Promise<PdfEngine> => (engine ??= load());

/** The PDF code in the background, or in the page itself where the browser refuses that. */
async function startWorker(url: string): Promise<Worker | undefined> {
  const w = await new Promise<Worker | undefined>((resolve) => {
    try {
      const w = new Worker(url);
      // The worker announces itself once its code has run.
      w.onmessage = () => resolve(w);
      w.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
  if (w) w.onmessage = w.onerror = null;
  else await import(/* @vite-ignore */ url);
  return w;
}

async function load(): Promise<PdfEngine> {
  const packed = blob('engine/pdf');
  if (!packed) throw new Error('no pdf engine');
  const buf = await new Response(packed.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  // u32 header length, JSON { name: [offset, length] }, then the files.
  const head = new DataView(buf).getUint32(0, true);
  const index: Record<string, [number, number]> = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, head)));
  const file = (name: string) => {
    const e = index[name];
    if (!e) throw new Error('not packed: ' + name);
    return new Uint8Array(buf, 4 + head + e[0], e[1]);
  };
  const script = (name: string) => URL.createObjectURL(new Blob([file(name)], { type: 'text/javascript' }));
  const lib = (await import(/* @vite-ignore */ script('pdf.min.mjs'))) as PdfEngine['lib'];
  // One worker for all documents: closing a document does not stop a worker passed in.
  const worker = new lib.PDFWorker({ port: await startWorker(script('pdf.worker.js')) } as ConstructorParameters<PdfEngine['lib']['PDFWorker']>[0]);
  const dirs: Record<string, string> = { cMapUrl: 'cmaps/', standardFontDataUrl: 'standard_fonts/', wasmUrl: 'wasm/' };
  class Packed {
    async fetch({ kind, filename }: { kind: string; filename: string }) {
      return file(dirs[kind] + filename).slice();
    }
  }
  return { lib, options: { worker, BinaryDataFactory: Packed, useWorkerFetch: false, disableWorkerRendering: true } as PdfEngine['options'] };
}
