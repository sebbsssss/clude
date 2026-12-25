/**
 * Guard: how long browsers may keep the static files.
 *
 * The dashboard and chat builds do not exist when the tests run, so the routes serve a small
 * stand-in for the repository from a temporary folder.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staticRoutes } from '../static.routes.js';

const FILES = [
  'dashboard/dist/index.html',
  'dashboard/dist/guest.html',
  'dashboard/dist/favicon.svg',
  'dashboard/dist/assets/index-B2IAIO7A.css',
  'dashboard/dist/assets/index-BenIOR2V.js',
  'chat/dist/index.html',
  'chat/dist/assets/index-CVSHNveN.js',
  'chat/dist/assets/FunnelSans-Variable-CHd52Xj3.ttf',
  'web/public/index.html',
  'web/public/docs.html',
  'web/public/colors_and_type.css',
  'web/public/memory-net.js',
  'web/public/samples/pack.json',
  'web/public/fonts/Old.ttf',
  'web/public/fonts/New.woff2',
  'web/public/logo/Icon.svg',
  'web/public/logo/Full.png',
];
const NO_STORE = 'no-cache, no-store, must-revalidate';

let root: string;
let app: express.Express;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'static-caching-'));
  for (const name of FILES) {
    const file = path.join(root, 'apps', name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(name));
  }
  app = express().use(staticRoutes(root));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('Cache-Control of static files', () => {
  it.each([
    // The hash in the name changes with the content.
    ['/dashboard/assets/index-B2IAIO7A.css', 'public, max-age=31536000, immutable'],
    ['/dashboard/assets/index-BenIOR2V.js', 'public, max-age=31536000, immutable'],
    ['/chat/assets/index-CVSHNveN.js', 'public, max-age=31536000, immutable'],
    ['/chat/assets/FunnelSans-Variable-CHd52Xj3.ttf', 'public, max-age=31536000, immutable'],
    // Public site: fonts 30 days, logos one day.
    ['/fonts/Old.ttf', 'public, max-age=2592000'],
    ['/fonts/New.woff2', 'public, max-age=2592000'],
    ['/logo/Icon.svg', 'public, max-age=86400'],
    ['/logo/Full.png', 'public, max-age=86400'],
    // Names without a hash that change together: checked on every visit.
    ['/', 'public, max-age=0'],
    ['/docs', 'public, max-age=0'],
    ['/colors_and_type.css', 'public, max-age=0'],
    ['/memory-net.js', 'public, max-age=0'],
    ['/samples/pack.json', 'public, max-age=0'],
    ['/dashboard/favicon.svg', 'public, max-age=3600'],
  ])('%s: %s', async (url, expected) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(expected);
  });

  it.each([
    ['/dashboard/', 'dashboard/dist/index.html'],
    ['/dashboard/setup', 'dashboard/dist/index.html'],
    ['/dashboard/explore', 'dashboard/dist/index.html'],
    ['/dashboard/assets/index-gone1234.js', 'dashboard/dist/index.html'],
    // The public pages have a page file without the login code.
    ['/ansem', 'dashboard/dist/guest.html'],
    ['/lotr', 'dashboard/dist/guest.html'],
    ['/dashboard/ansem', 'dashboard/dist/guest.html'],
    ['/dashboard/lotr', 'dashboard/dist/guest.html'],
    ['/chat/', 'chat/dist/index.html'],
    ['/chat/some-conversation', 'chat/dist/index.html'],
    ['/chat/assets/index-gone1234.js', 'chat/dist/index.html'],
  ])('%s answers with %s, which is never stored', async (url, page) => {
    const res = await request(app).get(url);
    expect(res.text).toContain(page);
    expect(res.headers['cache-control']).toBe(NO_STORE);
  });

  it.each(['/fonts/gone.woff2', '/logo/gone.svg'])('%s is a 404 without a cache time', async (url) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBeUndefined();
  });
});
