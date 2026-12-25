/**
 * The particle spheres of the landing page redraw thousands of points per frame.
 * They must rest while they are scrolled out of view, and never come back empty.
 */
import { readFileSync } from 'fs';
import path from 'path';
import vm from 'vm';
import { describe, expect, it } from 'vitest';

const SCRIPT = readFileSync(path.resolve(__dirname, '../../../../web/public/memory-net.js'), 'utf8');

/** Runs memory-net.js with a stand-in browser and three.js, and puts one sphere on the page. */
function showSphere({ withObserver = true } = {}) {
  let frames: Array<() => void> = [];
  let draws = 0;
  let empty = true;
  let resize = () => {};
  let scroll: ((entries: Array<{ isIntersecting: boolean }>) => void) | undefined;
  let Sphere: any;

  class IntersectionObserver {
    constructor(private readonly callback: NonNullable<typeof scroll>) {}
    observe() { scroll = this.callback; }
    disconnect() { scroll = undefined; }
  }
  class ResizeObserver {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
  }
  const THREE = {
    WebGLRenderer: class {
      setPixelRatio() {}
      setSize() { empty = true; }
      render() { draws++; empty = false; }
    },
    PerspectiveCamera: class { position = { set() {} }; lookAt() {} updateProjectionMatrix() {} },
    Scene: class { add() {} },
    Group: class { rotation = {}; add() {} },
    BufferGeometry: class { setAttribute() {} },
    Clock: class { getElapsedTime() { return 0; } },
    BufferAttribute: class {}, ShaderMaterial: class {}, Points: class {},
  };
  vm.runInNewContext(SCRIPT, {
    window: { THREE, ...(withObserver && { IntersectionObserver }) },
    document: { createElement: () => ({ style: {} }) },
    HTMLElement: class { style = {}; appendChild() {} getAttribute() { return 'C'; } },
    ResizeObserver,
    getComputedStyle: () => ({ position: 'absolute' }),
    customElements: { get: () => undefined, define: (_name: string, element: unknown) => (Sphere = element) },
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    cancelAnimationFrame: () => (frames = []),
  });
  const sphere = new Sphere();
  sphere.connectedCallback();

  return {
    sphere,
    resize: () => resize(),
    scrollTo: (isIntersecting: boolean) => scroll?.([{ isIntersecting }]),
    observed: () => scroll !== undefined,
    empty: () => empty,
    /** Lets the browser paint `count` frames and returns how often the sphere was drawn. */
    paint(count: number) {
      const before = draws;
      for (let i = 0; i < count; i++) {
        const due = frames;
        frames = [];
        due.forEach((callback) => callback());
      }
      return draws - before;
    },
  };
}

describe('landing page sphere', () => {
  it('rests while it is scrolled out of view and goes on when it returns', () => {
    const page = showSphere();
    page.scrollTo(true);
    expect(page.paint(10)).toBe(10);
    page.scrollTo(false);
    page.paint(1);
    expect(page.paint(10)).toBe(0);
    page.scrollTo(true);
    expect(page.paint(10)).toBe(10);
  });

  it('is drawn once more when the window is resized while it rests, because that empties the canvas', () => {
    const page = showSphere();
    page.scrollTo(false);
    page.paint(1);
    page.resize();
    expect(page.empty()).toBe(true);
    expect(page.paint(10)).toBe(1);
    expect(page.empty()).toBe(false);
  });

  it('stops watching when it is taken off the page and starts afresh when it is put back', () => {
    const page = showSphere();
    page.scrollTo(false);
    page.sphere.disconnectedCallback();
    expect(page.observed()).toBe(false);
    expect(page.paint(10)).toBe(0);
    page.sphere.connectedCallback();
    expect(page.observed()).toBe(true);
    expect(page.paint(10)).toBe(10);
  });

  it('keeps drawing in a browser without IntersectionObserver', () => {
    expect(showSphere({ withObserver: false }).paint(10)).toBe(10);
  });
});
