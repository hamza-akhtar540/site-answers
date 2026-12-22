// Who may turn a site on, see it and delete it. Two people type the same address, and only one of them can edit the site.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { hasChat } from '../src/ownership.ts';
import { DAY, PLANS } from '../src/plans.ts';
import { startService } from '../src/server.ts';
import { Store } from '../src/store.ts';

let lines = '';
let status = 200;
let moved = '';
const site = createServer((request, response) => {
  const path = request.url!;
  if (moved && path === '/~ann') {
    response.writeHead(302, { location: moved }).end();
  } else if (path === '/robots.txt' || path === '/sitemap.xml') {
    response.writeHead(404).end();
  } else {
    const links = [1, 2, 3, 4].map((page) => `<a href="${path === '/' ? '' : path}/p${page}">p</a>`).join('');
    response.writeHead(status, { 'content-type': 'text/html' })
      .end(`<title>T</title><main><h1>Page ${path}</h1><p>Words of ${path}. ${'More text. '.repeat(30)}</p>${/p\d$/.test(path) ? '' : links}</main>${lines}`);
  }
});
const store = new Store(':memory:');
let service: Awaited<ReturnType<typeof startService>>;
let origin = '';
let visitor = 0;

before(async () => {
  await new Promise<void>((resolve) => { site.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  service = await startService({
    store, crawlOptions: { allowPrivate: true, delayMs: 0 }, clientIpHeader: 'x-test-ip',
    plans: { ...PLANS, trial: { ...PLANS.trial, pages: 2 } },
  });
});
after(async () => {
  await service.close();
  site.closeAllConnections();
  site.close();
  store.close();
});
beforeEach(() => { lines = ''; status = 200; moved = ''; });

class Person {
  cookie = '';
  id = '';
  async ask(method: string, path = '', body?: unknown) {
    visitor += 1;
    const reply = await fetch(`${service.url}/api/sites${path}`, {
      method, headers: { cookie: this.cookie, 'x-test-ip': `198.51.${visitor >> 8}.${visitor & 255}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    this.cookie = reply.headers.get('set-cookie')?.split(';')[0] ?? this.cookie;
    return { status: reply.status, body: reply.status === 204 ? null : await reply.json() as any };
  }
  async add(address: string) {
    this.id = (await this.ask('POST', '', { address })).body.id;
    await settled(this.id);
    return this;
  }
  get lines() { return `<script src="x.js" defer></script><aiconnect-chat mcp="${service.url}/mcp/${this.id}"></aiconnect-chat>`; }
  check = async () => (await this.ask('POST', `/${this.id}/check`)).body.proof;
}
async function settled(id: string) {
  while (store.site(id)?.status === 'reading') {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const visit = async (id: string, from = origin) => (await fetch(`${service.url}/mcp/${id}`, { method: 'OPTIONS', headers: { origin: from } })).status;

test('the first visit after the lines are pasted turns the site on, and reads the rest of it', async () => {
  const [ann, mallory] = [await new Person().add(origin), await new Person().add(origin)];
  assert.notEqual(ann.id, mallory.id);
  assert.equal(store.site(ann.id)!.pages, 2);
  assert.equal(await visit(ann.id), 403);
  lines = ann.lines;
  assert.equal(await visit(ann.id, 'https://evil.example'), 403);
  assert.equal(store.site(ann.id)!.plan, 'trial');
  assert.equal(await visit(ann.id), 204);
  await settled(ann.id);
  const { plan, pages, expiresAt } = store.site(ann.id)!;
  assert.deepEqual({ plan, pages, expiresAt }, { plan: 'verified', pages: 5, expiresAt: null });
  // The owner's lines prove nothing for the other person.
  assert.equal(await visit(mallory.id), 403);
  assert.equal(await mallory.check(), 'missing');
  // Nor does that person's claim give them the owner's site.
  for (const [method, path] of [['GET', ''], ['GET', '/search?q=words'], ['POST', '/check'], ['POST', '/read'], ['DELETE', '']] as const) {
    assert.equal((await mallory.ask(method, `/${ann.id}${path}`)).status, 404, `${method} ${path}`);
    assert.equal((await new Person().ask(method, `/${ann.id}${path}`)).status, 404);
  }
  assert.deepEqual((await mallory.ask('GET')).body.map((each: { id: string }) => each.id), [mallory.id]);
  assert.ok(store.site(ann.id));
});

test('the lines count only as an element of the page', () => {
  const mcp = 'https://s.example/mcp/1';
  const tag = `<aiconnect-chat mcp="${mcp}"></aiconnect-chat>`;
  assert.equal(hasChat(`<div><p>x</p>${tag}</div>`, mcp), true);
  for (const html of [`<!-- ${tag} -->`, `<textarea>${tag}</textarea>`, `<pre>${tag.replace(/</g, '&lt;')}</pre>`,
    `<script>"${tag}"</script>`, `<template>${tag}</template>`, tag.replace('/1', '/12'), tag.replace('aiconnect-chat', 'my-chat')]) {
    assert.equal(hasChat(html, mcp), false, html);
  }
  assert.equal(hasChat('<b>'.repeat(50_000) + tag, 'other'), false);
});

test('on a shared host, one person\'s path proves nothing about another\'s', async () => {
  const ann = await new Person().add(`${origin}/~ann`);
  lines = ann.lines;
  moved = '/~mallory';
  assert.equal(await ann.check(), 'missing');
  moved = 'http://localhost:1/';
  assert.equal(await ann.check(), 'unreachable');
  moved = '';
  assert.equal(await ann.check(), 'found');
});

test('a site without its lines is kept seven days, then deleted with its data', async () => {
  const ann = await new Person().add(`${origin}/shop`);
  lines = ann.lines;
  assert.equal(await ann.check(), 'found');
  await settled(ann.id);
  store.logSearch(ann.id, 'words', 1);
  const now = Date.now();
  const nextDay = async (days: number) => { service.readings.sweep(now + days * DAY); await settled(ann.id); return store.site(ann.id); };

  // A site that is down has not dropped its lines.
  status = 500;
  assert.equal((await nextDay(1.1))!.expiresAt, null);
  status = 200;
  lines = '';
  const missing = (await nextDay(1.1))!;
  assert.match(missing.error!, /no longer on this site/);
  assert.equal(missing.pages, 5);
  assert.equal(await visit(ann.id), 204);
  assert.equal((await nextDay(2.2))!.expiresAt, missing.expiresAt);
  lines = ann.lines;
  assert.equal((await nextDay(2.2))!.expiresAt, null);
  lines = '';
  await nextDay(3.3);
  assert.equal(await nextDay(8), null);
  assert.equal(store.search(ann.id, 'words').length, 0);
  assert.equal(await visit(ann.id), 404);
});

test('a trial nobody turned on is deleted after seven days, and an owner can delete at once', async () => {
  const [ann, bob] = [await new Person().add(`${origin}/a`), await new Person().add(`${origin}/a`)];
  service.readings.sweep(Date.now() + 6 * DAY);
  assert.ok(store.site(bob.id));
  assert.equal((await ann.ask('DELETE', `/${ann.id}`)).status, 204);
  assert.equal(store.site(ann.id), null);
  assert.ok(store.search(bob.id, 'words').length);
  service.readings.sweep(Date.now() + 7.1 * DAY);
  assert.equal(store.site(bob.id), null);
});

test('a host holds five verified sites at most, and claims that prove nothing take no place', async () => {
  const full = new Store(':memory:');
  const add = (path: string, owner: string) => full.add(`https://shared.example${path}`, { owner, plan: 'trial' }).id;
  for (let claim = 0; claim < 20; claim += 1) { add('/', `mallory${claim}`); }
  const verified = [1, 2, 3, 4, 5, 6].map((page) => full.verify(add(`/${page}`, 'ann'), 5));
  assert.deepEqual(verified, [true, true, true, true, true, false]);
  full.close();
});
