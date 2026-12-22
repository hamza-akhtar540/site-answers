// The owner's whole path in a browser: type an address, search the pages, paste the lines, and open the site. The site
// is a copy of docs/, served by this script. The chat is TensorPass's published script, and a scripted wallet stands in
// for the visitor's AI: it asks for a search, then answers with a link from the result. So this checks the pages, the
// chat, the tools and AI Connect's guards together, and says nothing about how well a real model answers.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import type { Page } from 'playwright-core';
import { startService } from '../src/server.ts';
import { Store } from '../src/store.ts';

const QUESTION = 'How much does it cost?';
const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', css: 'text/css', woff2: 'font/woff2' };
let lines = '';
const site = createServer((request, response) => {
  const path = request.url === '/' ? '/index.html' : request.url!;
  const file = new URL(`../docs${path}`, import.meta.url);
  if (path.includes('..') || !existsSync(file)) {
    response.writeHead(404).end();
    return;
  }
  const type = TYPES[path.split('.').at(-1)!] ?? 'application/octet-stream';
  const body = readFileSync(file);
  // The published pages hold the lines of the public copy. Here they hold the ones this check was given, if any.
  response.writeHead(200, { 'content-type': type }).end(path.endsWith('.html')
    ? body.toString().replace(/<script [^]*<\/aiconnect-chat>\n(?=<\/body>)/, '').replace('</body>', `${lines}</body>`) : body);
});
await new Promise<void>((resolve) => { site.listen(0, '127.0.0.1', resolve); });
const address = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

const store = new Store(':memory:');
const service = await startService({ store, crawlOptions: { allowPrivate: true, delayMs: 0 } });
const browser = await chromium.launch({ channel: 'chrome' });
const shot = (page: Page, name: string, fullPage = false) => (
  page.screenshot({ path: new URL(`./${name}.png`, import.meta.url).pathname, fullPage }));
try {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const problems: string[] = [];
  // The chat first asks for the newest MCP revision, then for a stream of events. This server has neither, and its 400
  // and 405 are how the protocol says so.
  const expected = (text: string, url: string) => url.includes('/mcp/') && /status of (400|405)/.test(text);
  context.on('console', (message) => {
    if (message.type() === 'error' && !expected(message.text(), message.location().url)) {
      problems.push(`${message.text()} ${message.location().url}`);
    }
  });
  context.on('weberror', (error) => problems.push(error.error().message));
  await context.addInitScript((question) => {
    type Message = { role: string; content: string };
    const link = { connected: true, providerName: 'Scripted', model: 'test', reads: { image: false, pdf: false }, dictation: 'none' };
    const chats: { messages: Message[]; tools?: { name: string }[] }[] = [];
    Object.assign(window, { chats, aiwallet: {
      isAIWallet: true, host: 'extension', onLink: () => () => undefined,
      request: async (method: string, params: (typeof chats)[number], onEvent?: (event: unknown) => void) => {
        if (method !== 'chat') { return link; }
        chats.push(params);
        onEvent?.({ kind: 'start', providerName: 'Scripted', model: 'test' });
        const last = params.messages.at(-1)!;
        if (last.role !== 'tool') {
          return { model: 'test', finishReason: 'toolCalls', message: { role: 'assistant', content: '',
            toolCalls: [{ id: 'c1', name: 'search_site', arguments: { query: question } }] } };
        }
        const url = /"url":"([^"]+)"/.exec(last.content)?.[1];
        const content = `The answer is on [this page](${url}).`;
        onEvent?.({ kind: 'text', delta: content });
        return { model: 'test', finishReason: 'stop', message: { role: 'assistant', content } };
      },
    } });
  }, QUESTION);

  async function ask(page: Page) {
    const box = page.getByRole('textbox').first();
    await box.fill(QUESTION);
    await box.press('Enter');
    const answer = page.getByRole('link', { name: 'this page' });
    await answer.waitFor({ timeout: 15_000 });
    assert.equal(await answer.getAttribute('href'), `${address}questions.html#cost`);
    const chats = await page.evaluate(() => (window as unknown as { chats: { tools: { name: string }[] }[] }).chats);
    assert.deepEqual(chats[0]!.tools.map(({ name }) => name), ['search_site', 'read_page']);
  }

  const owner = await context.newPage();
  await owner.goto(service.url);
  await owner.getByLabel('Website address').fill(address);
  await owner.getByRole('button', { name: 'Read my site' }).click();
  await owner.getByText('5 pages read on').waitFor({ timeout: 20_000 });
  await owner.getByPlaceholder('A question your visitors ask').fill('do you keep my data');
  await owner.getByRole('button', { name: 'Search' }).click();
  await owner.locator('.hit').first().waitFor();
  await shot(owner, 'owner-trial', true);

  const [preview] = await Promise.all([context.waitForEvent('page'), owner.getByRole('link', { name: 'Open the chat' }).click()]);
  await ask(preview);
  await shot(preview, 'preview');

  await owner.getByRole('button', { name: 'Check my site now' }).click();
  await owner.getByText('The lines are not on that page yet.').waitFor({ timeout: 40_000 });
  await owner.getByPlaceholder('tpk_').fill('"><script>');
  await owner.getByText('A site key starts with tpk_').waitFor();
  assert.equal((await owner.locator('#code').innerText()).includes('data-site-key'), false);
  await owner.getByPlaceholder('tpk_').fill('tpk_test0123456789');
  await shot(owner, 'owner-key', true);
  assert.match(await owner.locator('#code').innerText(), /^<script [^>]* data-site-key="tpk_test0123456789" defer><\/script>\n<aiconnect-chat /);
  await owner.getByPlaceholder('tpk_').fill('');
  lines = await owner.locator('#code').innerText();
  const visitor = await context.newPage();
  await visitor.goto(address);
  await visitor.getByRole('button', { name: 'Open the chat' }).click();
  await ask(visitor);
  await shot(visitor, 'visitor');
  assert.equal(store.sites()[0]!.plan, 'verified');

  await owner.reload();
  await owner.getByText('The chat is on').waitFor();
  await owner.getByText('2 of 5,000 searches').waitFor();
  await shot(owner, 'owner-on', true);
  await owner.setViewportSize({ width: 375, height: 800 });
  assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot(owner, 'owner-phone', true);
  owner.on('dialog', (dialog) => void dialog.accept());
  await owner.getByRole('button', { name: 'Delete this site' }).click();
  await owner.locator('#site').waitFor({ state: 'hidden' });
  assert.equal(store.sites().length, 0);
  assert.deepEqual(problems, []);
  console.log('An owner added a site, tried it, pasted the lines and opened it, and its chat searched and answered with a link');
} finally {
  await browser.close();
  await service.close();
  site.closeAllConnections();
  site.close();
  store.close();
}
