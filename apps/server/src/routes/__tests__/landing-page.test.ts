/**
 * The landing page must not wait for the script that draws the particle sphere:
 * it comes from an outside host. A plain script tag in the head keeps the page
 * empty until that host has answered, and a deferred one keeps the document
 * unfinished, so a link to a #section only jumps there once the script is in.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import vm from 'vm';

const WEB_PUBLIC = path.resolve(__dirname, '../../../../web/public');

function headScriptTag(src: string): string {
  const head = readFileSync(path.join(WEB_PUBLIC, 'index.html'), 'utf8').split('</head>')[0];
  const tags = (head.match(/<script\b[^>]*\ssrc=[^>]*>/g) ?? []).filter((tag) => tag.includes(src));
  expect(tags).toHaveLength(1);
  return tags[0];
}

/** Runs memory-net.js in a bare stand-in for the browser and connects one sphere. */
function connectSphere() {
  let poll: (() => void) | undefined;
  let Sphere: any;
  const window: { THREE?: object } = {};
  const document = { readyState: 'interactive', createElement: () => ({ style: {} }) };
  class HTMLElement {
    style = {};
    appendChild() {}
  }
  vm.runInNewContext(readFileSync(path.join(WEB_PUBLIC, 'memory-net.js'), 'utf8'), {
    window,
    document,
    HTMLElement,
    getComputedStyle: () => ({ position: 'absolute' }),
    customElements: { get: () => undefined, define: (_name: string, element: unknown) => (Sphere = element) },
    setInterval: (fn: () => void) => ((poll = fn), 1),
    clearInterval: () => (poll = undefined),
  });
  const sphere = new Sphere();
  let built = 0;
  sphere._build = () => built++;
  sphere._run = () => {};
  sphere.connectedCallback();
  const wait = (ms: number) => {
    for (let t = 0; t < ms; t += 40) poll?.();
  };
  return { window, document, wait, built: () => built, waiting: () => poll !== undefined };
}

describe('landing page sphere scripts', () => {
  it('neither hold back the first paint nor let the outside host delay the end of the page', () => {
    expect(headScriptTag('three.min.js')).toMatch(/\sasync[\s>]/);
    expect(headScriptTag('/memory-net.js')).toMatch(/\sdefer[\s>]/);
  });

  it('build the sphere however late three.js arrives while the page is still loading', () => {
    const page = connectSphere();
    page.wait(30_000);
    expect(page.built()).toBe(0);
    page.window.THREE = {};
    page.wait(40);
    expect(page.built()).toBe(1);
    expect(page.waiting()).toBe(false);
  });

  it('stop waiting once the page has loaded without three.js', () => {
    const page = connectSphere();
    page.document.readyState = 'complete';
    page.wait(11_000);
    expect(page.waiting()).toBe(false);
    expect(page.built()).toBe(0);
  });
});
