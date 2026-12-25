/**
 * Guard: the web fonts stay small.
 *
 * The public pages and the chat each keep a copy of colors_and_type.css and of the fonts it loads.
 * CI does not build the chat, so a font path that points nowhere would only show up in a deploy.
 */
import { readFileSync } from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { staticRoutes } from '../static.routes.js';

const APPS = path.resolve(__dirname, '../../../..');
const WEB_CSS = path.join(APPS, 'web/public/colors_and_type.css');
const CHAT_CSS = path.join(APPS, 'chat/src/v2/styles/colors_and_type.css');
const MAX_TOTAL_BYTES = 125_000;

/** The files the @font-face rules of a style sheet load, as absolute paths. */
function fontFiles(cssPath: string): string[] {
  const faces = readFileSync(cssPath, 'utf8').match(/@font-face\s*{[^}]*}/g) ?? [];
  return faces.map((face) => {
    const src = /src:\s*url\("([^"]+)"\)\s*format\("woff2"\);/.exec(face);
    expect(src, `not a single WOFF2 source: ${face}`).not.toBeNull();
    return path.resolve(path.dirname(cssPath), src![1]);
  });
}

describe('web fonts', () => {
  it.each([['web', WEB_CSS], ['chat', CHAT_CSS]])('%s loads three real WOFF2 files within the size budget', (_app, css) => {
    const fonts = fontFiles(css).map((file) => readFileSync(file));
    expect(fonts).toHaveLength(3);
    for (const font of fonts) expect(font.toString('latin1', 0, 4)).toBe('wOF2');
    expect(fonts.reduce((sum, font) => sum + font.length, 0)).toBeLessThan(MAX_TOTAL_BYTES);
  });

  it('chat and web use the same fonts', () => {
    const web = fontFiles(WEB_CSS);
    const chat = fontFiles(CHAT_CSS);
    expect(chat.map((file) => path.basename(file))).toEqual(web.map((file) => path.basename(file)));
    chat.forEach((file, i) => expect(readFileSync(file).equals(readFileSync(web[i]))).toBe(true));
  });

  it('the server sends the public fonts as font/woff2', async () => {
    const app = express().use(staticRoutes());
    for (const file of fontFiles(WEB_CSS)) {
      const res = await request(app).get(`/fonts/${path.basename(file)}`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('font/woff2');
    }
  });
});
