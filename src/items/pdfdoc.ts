import type { PDFDocumentProxy } from 'pdfjs-dist';
import { readHead, readRange } from '../api';
import { pdfEngine } from './pdfengine';

const CHUNK = 256 * 1024;

/** Open a PDF reading only the parts that are needed. */
export async function openPdf(id: string): Promise<PDFDocumentProxy> {
  const [{ lib, options }, head] = await Promise.all([pdfEngine(), readHead(id, CHUNK)]);
  const common = { ...options, rangeChunkSize: CHUNK, disableAutoFetch: true, disableStream: true };
  const first = new Uint8Array(head.bytes);
  if (first.length >= head.total) return lib.getDocument({ ...common, data: first }).promise;
  const stop = new AbortController();
  const range = new lib.PDFDataRangeTransport(head.total, first);
  range.requestDataRange = (begin: number, end: number) => {
    readRange(id, begin, end, stop.signal).then(
      (b) => range.onDataRange(begin, new Uint8Array(b)),
      () => {},
    );
  };
  range.abort = () => stop.abort();
  return lib.getDocument({ ...common, range }).promise;
}

/** Render a page so that it is `width` device pixels wide. */
export async function renderPage(doc: PDFDocumentProxy, n: number, width: number): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: width / base.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  await page.render({ canvas, viewport }).promise;
  page.cleanup();
  return canvas;
}
