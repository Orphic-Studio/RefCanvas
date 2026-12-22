// Copies the fonts, character maps and decoders pdf.js loads at run time into public/.
import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const to = root + 'public/pdfjs/';
rmSync(to, { recursive: true, force: true });
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs'])
  cpSync(`${root}node_modules/pdfjs-dist/${dir}`, to + dir, { recursive: true });
