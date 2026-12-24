// Builds the package twice: for `import` (dist/esm) and for `require` (dist/cjs).
import { execFileSync } from 'node:child_process';
import { copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const here = import.meta.dirname ?? dirname(new URL(import.meta.url).pathname);
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
rmSync(join(here, 'dist'), { recursive: true, force: true });

for (const [folder, type, options] of [
  ['esm', 'module', ['--module', 'ESNext', '--moduleResolution', 'Bundler']],
  ['cjs', 'commonjs', ['--module', 'CommonJS', '--moduleResolution', 'Node10']],
]) {
  const outDir = join(here, 'dist', folder);
  const args = [tsc, join(here, 'src/index.ts'), '--outDir', outDir, '--declaration', '--strict', '--target', 'ES2022'];
  execFileSync(process.execPath, [...args, '--lib', 'ES2022,DOM', '--types', 'node', ...options], { cwd: here, stdio: 'inherit' });
  writeFileSync(join(outDir, 'package.json'), `${JSON.stringify({ type })}\n`);
}
copyFileSync(join(here, '../../LICENSE'), join(here, 'LICENSE'));
