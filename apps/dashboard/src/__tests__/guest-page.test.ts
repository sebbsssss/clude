/**
 * The public pages (guest.tsx) stay small only as long as nothing they import, however far down,
 * needs the login code (Privy), which is most of what the dashboard downloads.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Every package that a source file and the local files behind it import, lazily or not. */
function packagesOf(file: URL, packages = new Set<string>(), seen = new Set<string>()): Set<string> {
  if (seen.has(file.href)) return packages;
  seen.add(file.href);
  for (const [, name] of readFileSync(file, 'utf8').matchAll(/(?:from|import|import\()\s*['"]([^'"]+)['"]/g)) {
    if (!name.startsWith('.')) { packages.add(name); continue; }
    const target = ['', '.ts', '.tsx', '/index.ts'].map((end) => new URL(name + end, file)).filter((u) => existsSync(u)).pop();
    if (!target) throw new Error(`${name}, imported by ${file.pathname}, not found`);
    if (/\.tsx?$/.test(target.pathname)) packagesOf(target, packages, seen);
  }
  return packages;
}
const usesLogin = (packages: Set<string>) => [...packages].some((name) => name.startsWith('@privy-io/'));

describe('guest.tsx', () => {
  it('reaches both public pages but no login code', () => {
    const packages = packagesOf(new URL('../guest.tsx', import.meta.url));
    expect(packages).toContain('three');
    expect(usesLogin(packages)).toBe(false);
    // The same search does find it in the dashboard.
    expect(usesLogin(packagesOf(new URL('../main.tsx', import.meta.url)))).toBe(true);
  });
});
