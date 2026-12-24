/**
 * The public pages of the memory API: what it does and costs (/memory-api) and how to use it
 * (/memory-api/docs). The prices come from the list that the checkout uses. The documentation is
 * written in docs.md, which coding assistants can also read as it is.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import type { Response } from 'express';
import { Marked } from 'marked';
import { config } from '@clude/shared/config';
import { PLANS } from '../lib/memory-api/plans.js';

const FOLDER = path.join(__dirname, '..', '..', '..', 'web', 'memory-api');

interface Page {
  address: string;
  title: string;
  description: string;
  content: string;
}

export function memoryApiPageRoutes(): Router {
  const router = Router();
  if (!config.memoryApi.enabled) {
    // Nobody should be offered what this server does not sell. Links to the pages still lead somewhere.
    router.get(['/memory-api', '/memory-api/*'], (_req, res) => res.redirect('/docs'));
    return router;
  }

  const docs = read('docs.md');
  const { article, contents } = renderDocs(docs);
  const overviewPage = frame({
    address: '/memory-api',
    title: 'Clude Memory API: long-term memory for your app',
    description: 'Send Clude each conversation. It keeps the facts that matter, replaces outdated ones, and gives you the right ones before your app answers. Free to start.',
    content: fill(read('overview.html'), { free_adds: PLANS.free.adds.toLocaleString('en-US'), plans: planCards() }),
  });
  const docsPage = frame({
    address: '/memory-api/docs',
    title: 'Clude Memory API documentation',
    description: 'How to add, search, change and delete memories with the Clude Memory API, in JavaScript, Python and over HTTP.',
    content: fill(read('docs.html'), { article, contents }),
  });

  const send = (type: string, body: string) => (_req: unknown, res: Response) => {
    res.set('Cache-Control', 'public, max-age=300').type(type).send(body);
  };
  router.get('/memory-api', send('html', overviewPage));
  router.get('/memory-api/docs', send('html', docsPage));
  router.get('/memory-api/docs.md', send('text/markdown', docs));
  return router;
}

/** A file of the pages, with the address where customers get help. */
function read(name: string): string {
  const { supportEmail } = config.memoryApi;
  const support = supportEmail ? `mailto:${supportEmail}` : 'https://github.com/sebbsssss/clude/issues';
  return fill(readFileSync(path.join(FOLDER, name), 'utf8'), { support });
}

function fill(text: string, values: Record<string, string>): string {
  return Object.entries(values).reduce((filled, [name, value]) => filled.replaceAll(`{{${name}}}`, () => value), text);
}

function frame(page: Page): string {
  return fill(read('frame.html'), { ...page });
}

function planCards(): string {
  const count = (n: number) => n.toLocaleString('en-US');
  return Object.entries(PLANS)
    .map(([id, plan]) => {
      const free = plan.monthlyUsd === 0;
      return `
      <div class="ma-plan">
        <h3>${plan.name}</h3>
        <p class="ma-plan__price">$${plan.monthlyUsd} <small>a month</small></p>
        <ul>
          <li>${count(plan.adds)} conversations a month</li>
          <li>${count(plan.searches)} searches a month</li>
          <li>${count(plan.memories)} stored memories</li>
        </ul>
        <a class="btn ${free ? 'btn--ghost' : 'btn--brand'}" href="/dashboard/api${free ? '' : `?plan=${id}`}">${free ? 'Start free' : `Choose ${plan.name}`}</a>
      </div>`;
    })
    .join('');
}

function renderDocs(markdown: string): { article: string; contents: string } {
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth, text }) {
        return `<h${depth} id="${idOf(text)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
    },
    hooks: {
      postprocess: (html) => html.replaceAll('<table>', '<div class="ma-table"><table>').replaceAll('</table>', '</table></div>'),
    },
  });
  const contents = marked
    .lexer(markdown)
    .flatMap((token) => (token.type === 'heading' && token.depth === 2 ? [`    <a href="#${idOf(token.text)}">${token.text}</a>`] : []))
    .join('\n');
  return { article: marked.parse(markdown, { async: false }), contents };
}

function idOf(heading: string): string {
  return heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
