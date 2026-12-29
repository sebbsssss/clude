// Builds everything the server hands out into dist/. The program packs that folder into itself.
//
// Addresses inside the pages are those of https://clude.io. A server that runs somewhere else puts
// its own address in their place, see src/http/site.rs.

import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { build, context } from 'esbuild';
import { Marked, Renderer } from 'marked';

const here = dirname(fileURLToPath(import.meta.url));
const at = (...parts) => join(here, ...parts);
const read = (...parts) => readFileSync(at(...parts), 'utf8');
const SITE = 'https://clude.io';

const watching = process.argv.includes('--watch');
const plans = JSON.parse(read('../plans.json'));

/** The app may know how many times the chat of the free plan another one has, but not what a chat costs us. */
const offers = {
  name: 'offers',
  setup({ onResolve, onLoad }) {
    onResolve({ filter: /^offers$/ }, () => ({ path: 'offers', namespace: 'offers' }));
    onLoad({ filter: /.*/, namespace: 'offers' }, () => {
      const shown = plans.map(({ chat_usd, ...plan }) => ({ ...plan, chat_times: Math.round(chat_usd / plans[0].chat_usd) }));
      return { contents: JSON.stringify(shown), loader: 'json' };
    });
  },
};

const options = {
  absWorkingDir: here,
  entryPoints: { site: 'site/site.ts', app: 'app/main.tsx', 'site-look': 'styles/site.css', 'app-look': 'styles/app.css' },
  outdir: 'dist/assets',
  entryNames: '[name]-[hash]',
  chunkNames: '[name]-[hash]',
  assetNames: '[name]-[hash]',
  publicPath: '/assets',
  loader: { '.woff2': 'file', '.svg': 'text' },
  bundle: true,
  minify: true,
  format: 'esm',
  splitting: true,
  target: ['chrome111', 'firefox114', 'safari16.4'],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
  plugins: [offers, { name: 'pages', setup: ({ onEnd }) => onEnd((result) => result.errors.length || pages(result.metafile)) }],
};

rmSync(at('dist'), { recursive: true, force: true });
if (watching) {
  const running = await context(options);
  await running.watch();
} else {
  await build(options);
}

/** Where the built files ended up, by the name they were asked for. */
function places(metafile) {
  const found = {};
  for (const [path, { entryPoint, inputs }] of Object.entries(metafile.outputs)) {
    const source = entryPoint ?? Object.keys(inputs)[0];
    if (source) found[source] ??= path.replace(/^dist/, '');
  }
  return found;
}

/** Everything that `path` cannot start without. */
function needed(metafile, path, found = []) {
  for (const it of metafile.outputs[`dist${path}`].imports) {
    const part = it.path.replace(/^dist/, '');
    if (it.kind !== 'import-statement' || found.includes(part)) continue;
    found.push(part);
    needed(metafile, part, found);
  }
  return found;
}

function pages(metafile) {
  const place = places(metafile);
  const parts = {
    logo: read('images/logo.svg').trim(),
    plans: planTable(),
    siteLook: place['styles/site.css'],
    siteScript: place['site/site.ts'],
    appLook: place['styles/app.css'],
    appScript: place['app/main.tsx'],
    // Without these a browser finds out about the parts of the app only after reading the first one.
    appParts: needed(metafile, place['app/main.tsx']).map((path) => `<link rel="modulepreload" href="${path}">`).join('\n'),
    font: place['fonts/funnel-sans.woff2'],
    year: String(new Date().getFullYear()),
  };
  const layout = read('site/layout.html');
  const addresses = [];

  const put = (path, content) => {
    mkdirSync(dirname(at('dist', path)), { recursive: true });
    writeFileSync(at('dist', path), content);
  };
  const page = (path, { title, description, look = 'plain', body, listed = true }) => {
    const address = `/${path.replace(/(^|\/)index\.html$/, '').replace(/\.html$/, '')}`;
    if (listed) addresses.push(address);
    put(path, fill(layout, { ...parts, title, description, look, address: address === '/' ? '' : address, body: fill(body, parts) }));
  };

  for (const file of readdirSync(at('site/pages'))) {
    const [about, content] = head(read('site/pages', file));
    if (file.endsWith('.md')) {
      const { html, contents } = document(content);
      const body = fill(read('site/document.html'), { title: about.title, contents, text: html });
      page(file.replace(/\.md$/, '.html'), { ...about, body });
      if (about.raw) put(file, `# ${about.title}\n\n${content.trim()}\n`);
    } else {
      page(file, { ...about, body: content, listed: about.listed !== 'no' });
    }
  }

  put('app.html', fill(read('app/index.html'), parts));
  cpSync(at('images'), at('dist'), { recursive: true, filter: (path) => !path.endsWith('logo.svg') });
  put(
    'llms.txt',
    `# Clude\n\n> One memory for all your AI apps. Clude keeps short notes about a person in plain sentences, and lends them to the apps the person connects. Developers can give the users of their own apps a memory through an API.\n\n- [Docs](${SITE}/docs.md): connecting apps through MCP, and the API with all calls, limits and errors\n- [Prices](${SITE}/pricing)\n- [Privacy](${SITE}/privacy): what is stored, and who else gets to see it\n`,
  );
  put('robots.txt', `User-agent: *\nDisallow: /app\nDisallow: /api\n\nSitemap: ${SITE}/sitemap.xml\n`);
  put(
    'sitemap.xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${addresses
      .map((path) => `<url><loc>${SITE}${path}</loc></url>`)
      .join('\n')}\n</urlset>\n`,
  );
  pack(at('dist'));
  const size = (path) => gzipSync(readFileSync(at('dist', path))).length;
  const kb = (n) => `${(n / 1000).toFixed(1)} KB`;
  console.log(`app: ${kb(size(parts.appScript))} script, ${kb(size(parts.appLook))} style. website: ${kb(size('index.html'))} page, ${kb(size(parts.siteLook))} style`);
}

/** Puts values where the names in double braces are. A name nobody knows is a mistake. */
function fill(text, values) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (values[name] === undefined) throw new Error(`Nothing to put in for {{${name}}}`);
    return values[name];
  });
}

/** The first lines of a page say what it is called: `title: …`, up to a line of dashes. */
function head(text) {
  const [top, ...rest] = text.split(/^---$/m);
  const about = Object.fromEntries(
    top
      .trim()
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]),
  );
  return [about, rest.join('---')];
}

function document(text) {
  const contents = [];
  const name = (html) => html.replace(/<[^>]+>/g, '').toLowerCase().replace(/&[a-z#0-9]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const renderer = {
    heading({ tokens, depth }) {
      const html = this.parser.parseInline(tokens);
      if (depth === 2) contents.push(`<li><a href="#${name(html)}">${html}</a></li>`);
      return `<h${depth} id="${name(html)}">${html}</h${depth}>\n`;
    },
    table(token) {
      return `<div class="table">${Renderer.prototype.table.call(this, token)}</div>`;
    },
    code(token) {
      const html = Renderer.prototype.code.call(this, token).trim().replace('<pre>', '<pre tabindex="0">');
      return `<div class="code">${html}<button class="button small" data-copy>Copy</button></div>\n`;
    },
  };
  const html = new Marked({ renderer }).parse(text);
  return { html, contents: contents.join('') };
}

function planTable() {
  const count = (n) => n.toLocaleString('en-US');
  // What the month's chat is enough for, roughly: about 2.2 cents for an answer of the big model with
  // its history, and a tenth of a cent for one of the fast model. The big one may use four fifths of it,
  // see src/models.rs.
  const about = (n) => count(Number(n.toPrecision(n < 1000 ? 1 : 2)));
  return plans
    .map((plan) => {
      const [opus, haiku] = [about((plan.chat_usd * 0.8) / 0.022), about(plan.chat_usd / 0.001)];
      const chat = plan.first_model.includes('haiku')
        ? `about ${haiku} answers a month from Haiku, or about ${opus} from Opus`
        : `about ${opus} answers a month from Opus, or about ${haiku} from Haiku`;
      return `<article class="plan${plan.id === 'starter' ? ' chosen' : ''}">
  <h2>${plan.name}</h2>
  <p class="price"><b>$${plan.monthly_usd}</b> ${plan.monthly_usd ? 'a month' : 'for as long as you like'}</p>
  <ul>
    <li><b>Chat</b> ${chat}</li>
    <li><b>Memory</b> ${count(plan.memories)} notes</li>
    <li><b>Apps and API</b> ${count(plan.adds)} additions and ${count(plan.searches)} searches a month</li>
  </ul>
  <a class="button${plan.id === 'starter' ? '' : ' quiet'}" href="/app${plan.monthly_usd ? `/settings?plan=${plan.id}` : ''}">${plan.monthly_usd ? `Choose ${plan.name}` : 'Start free'}</a>
</article>`;
    })
    .join('\n');
}

/** Next to every text file lies a small version of it, so that nobody has to pack it again. */
function pack(folder) {
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !/\.(html|css|js|svg|txt|xml|md|json|webmanifest)$/.test(entry.name)) continue;
    const content = readFileSync(path);
    if (content.length < 600) continue;
    const quality = watching ? 4 : 11;
    writeFileSync(`${path}.br`, brotliCompressSync(content, { params: { [constants.BROTLI_PARAM_QUALITY]: quality } }));
    writeFileSync(`${path}.gz`, gzipSync(content, { level: 9 }));
  }
}
