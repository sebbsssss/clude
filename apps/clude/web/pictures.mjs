// Draws the pictures in images/ that cannot be SVG: the icons for home screens, and the one that shows
// up when somebody shares a link. Only needed after a change of the logo or of the first sentence.
//
//   npm install --no-save playwright && node pictures.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(import.meta.url)('playwright');
const read = (path) => readFileSync(join(here, path));

const mark = read('images/icon.svg').toString();
const white = mark.replace('#24f', '#fff');
const logo = read('images/logo.svg').toString();
const font = `data:font/woff2;base64,${read('fonts/funnel-sans.woff2').toString('base64')}`;

const browser = await chromium.launch();
async function draw(name, width, height, html, see_through = false) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.setContent(`<!doctype html><style>
    @font-face { font-family: Funnel; src: url(${font}); font-weight: 300 800 }
    * { margin: 0; box-sizing: border-box }
    body { width: ${width}px; height: ${height}px; overflow: hidden; font-family: Funnel }
    svg { display: block }
  </style>${html}`);
  await page.evaluate(() => document.fonts.ready);
  writeFileSync(join(here, 'images', name), await page.screenshot({ omitBackground: see_through }));
  await page.close();
}

const icon = (svg, share, ground) =>
  `<body style="display: grid; place-items: center; background: ${ground}"><div style="width: ${share}%">${svg}</div>`;
await draw('icon-512.png', 512, 512, icon(mark, 100, 'transparent'), true);
// Phones cut their own shape out of this one: what matters lies within the middle.
await draw('icon-full-512.png', 512, 512, icon(white, 62, '#24f'));
await draw('apple-touch-icon.png', 180, 180, icon(white, 68, '#24f'));

const cards = ['Is moving to Porto in March', 'Is allergic to peanuts', 'Has a dog called Rex'];
await draw(
  'picture.png',
  1200,
  630,
  `<style>
    body { padding: 64px 72px; background: #24f; color: #fff }
    .logo { width: 176px; fill: #fff }
    h1 { margin-top: 62px; font-size: 128px; font-weight: 500; line-height: 0.98; letter-spacing: -0.045em }
    ul { display: flex; gap: 14px; margin-top: 66px; padding: 0; list-style: none; white-space: nowrap }
    li { padding: 20px 28px 22px 34px; background: #fff; color: #24f; font-size: 27px; font-weight: 500;
         clip-path: polygon(18px 0, 100% 0, 100% 100%, 0 100%, 0 18px) }
  </style>
  <div class="logo">${logo}</div>
  <h1>One memory<br>for all your AI</h1>
  <ul>${cards.map((it) => `<li>${it}</li>`).join('')}</ul>`,
);
await browser.close();
