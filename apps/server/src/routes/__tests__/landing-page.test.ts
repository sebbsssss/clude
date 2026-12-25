/**
 * The landing page's text must not wait for the scripts that draw the particle
 * sphere: one of them comes from an outside host, and a plain script tag in the
 * head keeps the page empty until that host has answered.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const LANDING_PAGE = path.resolve(__dirname, '../../../../web/public/index.html');

function headScriptTags(): string[] {
  const head = readFileSync(LANDING_PAGE, 'utf8').split('</head>')[0];
  return head.match(/<script\b[^>]*\ssrc=[^>]*>/g) ?? [];
}

describe('landing page head scripts', () => {
  it('are all deferred, so none of them holds back the first paint', () => {
    const tags = headScriptTags();
    expect(tags.length).toBeGreaterThan(0);
    expect(tags.filter((tag) => !/\sdefer(?=[\s>=])/.test(tag))).toEqual([]);
  });

  it('keep three.js before memory-net.js, and neither is async, which would drop that order', () => {
    const tags = headScriptTags();
    const three = tags.findIndex((tag) => tag.includes('three.min.js'));
    const memoryNet = tags.findIndex((tag) => tag.includes('/memory-net.js'));
    expect(three).toBeGreaterThanOrEqual(0);
    expect(memoryNet).toBeGreaterThan(three);
    expect(tags.filter((tag) => /\sasync(?=[\s>=])/.test(tag))).toEqual([]);
  });
});
