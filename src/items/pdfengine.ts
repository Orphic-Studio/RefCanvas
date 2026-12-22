// Loaded on demand: pdf.js is large and most canvases open without needing it.
import * as lib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

lib.GlobalWorkerOptions.workerSrc = workerUrl;

type Options = Extract<Parameters<typeof lib.getDocument>[0], { url?: unknown }>;

export interface PdfEngine {
  lib: typeof lib;
  options: Options;
}

/** The browser viewer replaces this module with viewer/pdfengine.ts. */
export async function pdfEngine(): Promise<PdfEngine> {
  return {
    lib,
    options: {
      cMapUrl: '/pdfjs/cmaps/',
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      wasmUrl: '/pdfjs/wasm/',
      iccUrl: '/pdfjs/iccs/',
    },
  };
}
