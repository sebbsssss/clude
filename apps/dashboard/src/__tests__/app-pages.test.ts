/**
 * What the dashboard downloads before it can show its menu. A page that App.tsx imports directly
 * makes that file larger for everybody; a page that is loaded when needed must not bring a style
 * sheet that imports from another host, because the page fails where that host is blocked.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const app = new URL('../App.tsx', import.meta.url);
const source = readFileSync(app, 'utf8');
const lazyPages = [...source.matchAll(/import\('(\.\/pages\/[^']+)'\)/g)].map((m) => m[1]!);

/** The style sheets that a file imports, directly or through other files. */
function styles(name: string, from: URL, seen = new Set<string>()): URL[] {
  const file = ['', '.ts', '.tsx'].map((ext) => new URL(name + ext, from)).find((f) => /\.\w+$/.test(f.pathname) && existsSync(f));
  if (!file || seen.has(file.href)) return [];
  seen.add(file.href);
  if (file.pathname.endsWith('.css')) return [file];
  const imports = readFileSync(file, 'utf8').matchAll(/^(?:import|\} from) [^;]*?'(\.[^']+)'/gm);
  return [...imports].flatMap((m) => styles(m[1]!, file, seen));
}

describe('pages of the dashboard', () => {
  it('has only the landing page and the overview in the main file', () => {
    const direct = [...source.matchAll(/from '(\.\/pages\/[^']+)'/g)].map((m) => m[1]);
    expect(direct).toEqual(['./pages/Landing', './pages/Overview']);
    expect(lazyPages).toHaveLength(9);
  });

  it('loads no page later whose style sheet needs another host', () => {
    const sheets = lazyPages.flatMap((page) => styles(page, app));
    expect(sheets.map((s) => s.pathname.split('/').pop())).toEqual(['Wiki.css']);
    for (const sheet of sheets) expect(readFileSync(sheet, 'utf8')).not.toMatch(/@import\s+(?:url\()?['"]?(?:https?:)?\/\//);
  });
});
