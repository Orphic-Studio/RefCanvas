// Builds what the app writes into canvases saved as web pages:
//   src-tauri/viewer/viewer.html  the read-only viewer, in one file
//   src-tauri/viewer/pdf.bin      pdf.js and its data, added only when a canvas has a PDF
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url)).replaceAll('\\', '/');
const out = root + 'src-tauri/viewer/';

/** Modules that talk to the app, and what replaces them in the page. */
const swap = {
  [root + 'src/api.ts']: root + 'src/viewer/api.ts',
  [root + 'src/items/pdfengine.ts']: root + 'src/viewer/pdfengine.ts',
};

const result = await build({
  root, configFile: false, logLevel: 'warn', publicDir: false,
  plugins: [{
    name: 'viewer-modules', enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer) return null;
      const r = await this.resolve(source, importer, { ...options, skipSelf: true });
      return (r && swap[r.id.replaceAll('\\', '/')]) ?? null;
    },
  }],
  build: {
    write: false, target: 'es2022', modulePreload: false, cssCodeSplit: false,
    rollupOptions: { input: root + 'src/viewer/main.ts', output: { format: 'es', codeSplitting: false } },
  },
});
const files = (Array.isArray(result) ? result[0] : result).output;
const code = files.filter((f) => f.type === 'chunk');
if (code.length !== 1) throw new Error('the viewer must be one script');
if (/@tauri-apps|__TAURI/.test(code[0].code)) throw new Error('app code got into the viewer');
// These sequences would end or confuse the script element.
const js = code[0].code.trim().replace(/<\/script/gi, '<\\/script').replaceAll('<!--', '\\x3C!--');
const css = files.filter((f) => f.fileName.endsWith('.css')).map((f) => f.source).join('');
const hash = createHash('sha256').update(js).digest('base64');

// Nothing is loaded from the network, except a video the reader starts on a hosted page.
const csp = [
  "default-src 'none'", `script-src 'sha256-${hash}' blob: 'wasm-unsafe-eval'`, 'worker-src blob:', "style-src 'unsafe-inline'",
  'img-src blob: data:', 'media-src blob:', 'font-src blob: data:', 'connect-src blob: data:',
  'frame-src https://www.youtube-nocookie.com https://player.vimeo.com', "base-uri 'none'", "form-action 'none'",
].join('; ');

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="RefCanvas">
<title><!--TITLE--></title>
<style>${css}</style>
</head>
<body>
<main id="stage" dir="ltr"><div id="world"></div><canvas id="overlay"></canvas></main>
<div id="ui"><div class="viewer-loading">…</div><noscript>Open this file in a browser with JavaScript enabled.</noscript></div>
<script type="module">${js}</script>
<!--DATA-->
</body>
</html>
`;
for (const m of ['<!--DATA-->', '<!--TITLE-->']) if (html.split(m).length !== 2) throw new Error('marker ' + m);

const pdfjs = root + 'node_modules/pdfjs-dist/';
// Browsers refuse module workers in a page opened from disk, so the worker becomes a plain script.
const worker = await build({
  root, configFile: false, logLevel: 'warn', publicDir: false,
  plugins: [{ name: 'script-address', transform: (code) => code.replaceAll('import.meta.url', 'self.location.href') }],
  build: {
    write: false, target: 'es2022',
    lib: { entry: pdfjs + 'build/pdf.worker.min.mjs', formats: ['iife'], name: 'pdfjsWorkerModule' },
    rollupOptions: { output: { codeSplitting: false } },
  },
});
const workerCode = (Array.isArray(worker) ? worker[0] : worker).output;
if (workerCode.length !== 1) throw new Error('the pdf worker must be one script');
const pack = [['pdf.min.mjs', readFileSync(pdfjs + 'build/pdf.min.mjs')], ['pdf.worker.js', Buffer.from(workerCode[0].code)]];
for (const dir of ['cmaps', 'standard_fonts', 'wasm'])
  // The JavaScript engine (for scripted forms) and the fallbacks for browsers without WebAssembly are left out.
  for (const f of readdirSync(pdfjs + dir)) if (!/quickjs|nowasm/i.test(f)) pack.push([`${dir}/${f}`, readFileSync(`${pdfjs}${dir}/${f}`)]);
const index = {};
const bodies = [];
let at = 0;
for (const [name, b] of pack) {
  index[name] = [at, b.length];
  bodies.push(b);
  at += b.length;
}
const head = Buffer.from(JSON.stringify(index));
const size = Buffer.alloc(4);
size.writeUInt32LE(head.length);
const bin = gzipSync(Buffer.concat([size, head, ...bodies]), { level: 9 });

mkdirSync(out, { recursive: true });
/** Leave unchanged files alone so that the app is not recompiled for nothing. */
const put = (name, data) => {
  let old = null;
  try {
    old = readFileSync(out + name);
  } catch {}
  if (!old || !old.equals(Buffer.from(data))) writeFileSync(out + name, data);
};
put('viewer.html', html);
put('pdf.bin', bin);
console.log(`viewer.html ${Math.round(html.length / 1024)} KB, pdf.bin ${Math.round(bin.length / 1024)} KB`);
