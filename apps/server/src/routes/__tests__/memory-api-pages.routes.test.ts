import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { memoryApi } = vi.hoisted(() => ({ memoryApi: { enabled: true, supportEmail: '' } }));
vi.mock('@clude/shared/config', () => ({ config: { memoryApi } }));

import { PLANS } from '../../lib/memory-api/plans';
import { memoryApiPageRoutes } from '../memory-api-pages.routes';

const page = (address: string) => request(express().use(memoryApiPageRoutes())).get(address);

beforeEach(() => Object.assign(memoryApi, { enabled: true, supportEmail: '' }));

describe('pages of the memory API', () => {
  it('shows the plans that the checkout sells', async () => {
    const { text, headers } = await page('/memory-api').expect(200);
    expect(headers['content-type']).toContain('text/html');
    for (const [id, plan] of Object.entries(PLANS)) {
      expect(text).toContain(`<h3>${plan.name}</h3>`);
      expect(text).toContain(`$${plan.monthlyUsd} <small>a month</small>`);
      for (const amount of [plan.adds, plan.searches, plan.memories]) expect(text).toContain(amount.toLocaleString('en-US'));
      if (plan.monthlyUsd > 0) expect(text).toContain(`href="/dashboard/api?plan=${id}"`);
    }
  });

  it('leaves no gap and no link into nowhere', async () => {
    const pages: Record<string, string> = {};
    for (const address of ['/memory-api', '/memory-api/docs']) pages[address] = (await page(address).expect(200)).text;
    for (const [address, text] of Object.entries(pages)) {
      expect(text).not.toContain('{{');
      for (const [, target, anchor] of text.matchAll(/href="(\/memory-api[^"#]*)?#([^"]+)"/g)) {
        expect(pages[target ?? address], `${address} links to ${target ?? ''}#${anchor}`).toContain(`id="${anchor}"`);
      }
    }
  });

  it('documents every field and every error', async () => {
    const { text } = await page('/memory-api/docs.md').expect(200);
    const fields = ['messages', 'user_id', 'agent_id', 'app_id', 'run_id', 'metadata', 'infer', 'instructions', 'timestamp', 'query', 'limit', 'min_score', 'cursor'];
    const errors = [
      'invalid_request', 'invalid_key', 'monthly_limit_reached', 'storage_full', 'not_found', 'duplicate', 'too_large',
      'declined', 'too_long', 'busy', 'too_many_requests', 'unavailable', 'internal',
    ];
    for (const name of [...fields, ...errors]) expect(text).toContain(`\`${name}\``);
  });

  it('sends people with questions to the support address, or to GitHub without one', async () => {
    expect((await page('/memory-api')).text).toContain('href="https://github.com/sebbsssss/clude/issues"');
    memoryApi.supportEmail = 'help@example.com';
    for (const address of ['/memory-api', '/memory-api/docs']) expect((await page(address)).text).toContain('href="mailto:help@example.com"');
    expect((await page('/memory-api/docs.md')).text).toContain('(mailto:help@example.com)');
  });

  it('offers nothing while the API is switched off', async () => {
    memoryApi.enabled = false;
    for (const address of ['/memory-api', '/memory-api/docs']) {
      const res = await page(address);
      expect([res.status, res.headers.location]).toEqual([302, '/docs']);
    }
  });
});
