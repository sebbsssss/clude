// Lets a test use a part of the app as it is.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

export async function load(file) {
  const folder = mkdtempSync(join(tmpdir(), 'clude-web-'));
  const outfile = join(folder, 'part.mjs');
  // Parts of the app look at the page as soon as they are loaded.
  const banner = {
    js: [
      "globalThis.location ??= new URL('https://clude.test/app');",
      'globalThis.document ??= { addEventListener() {}, querySelectorAll: () => [], documentElement: { dataset: {} } };',
      'globalThis.addEventListener ??= () => {};',
      'globalThis.matchMedia ??= () => ({ matches: true, addEventListener() {} });',
      'globalThis.history ??= { pushState() {}, replaceState() {} };',
    ].join('\n'),
  };
  await build({ entryPoints: [file], outfile, bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], conditions: ['import'], jsx: 'automatic', jsxImportSource: 'preact', banner, logLevel: 'error' });
  try {
    return await import(pathToFileURL(outfile));
  } finally {
    rmSync(folder, { recursive: true });
  }
}
