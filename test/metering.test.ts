// The counts that hold a site to its month and a visitor to their share.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { CALLS_PER_VISITOR_DAY, PLANS } from '../src/plans.ts';
import { startService } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { groupOf } from '../src/visitor.ts';

const PAGE = { siteName: null, skipped: [], truncated: false, pages: [{ url: 'https://a.example/', title: 'A',
  sections: [{ heading: 'A', anchor: null, blocks: ['We sell kayaks.'] }] }] };

async function serve(t: TestContext, callsPerMonth: number, store = new Store(':memory:')) {
  const { id } = store.add('https://a.example/');
  store.finishReading(id, PAGE);
  const service = await startService({ store, clientIpHeader: 'x-test-ip', plans: { ...PLANS, demo: { ...PLANS.demo, callsPerMonth } } });
  t.after(async () => { await service.close(); store.close(); });
  const send = (body: unknown, ip = '198.51.100.1') => fetch(`${service.url}/mcp/${id}`, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-test-ip': ip } });
  const search = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_site', arguments: { query: 'kayaks' } } };
  const ask = async (ip?: string) => (await send(search, ip)).text();
  return { store, id, send, search, ask };
}

test('processes that take at the same time never pass the limit', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'site-answers-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const file = join(folder, 'a.db');
  const store = new Store(file);
  t.after(() => store.close());
  const { id } = store.add('https://a.example/');
  const run = promisify(execFile);
  const got = await Promise.all([1, 2, 3, 4].map(async () => (
    Number((await run(process.execPath, [join(import.meta.dirname, 'take.ts'), file, id, '700', '500'])).stdout))));
  assert.equal(got.reduce((total, each) => total + each, 0), 700);
  const { used, refused } = store.usage(id);
  assert.deepEqual({ used, refused }, { used: 700, refused: 1300 });
});

test('a month ends at midnight UTC on its last day', () => {
  const store = new Store(':memory:');
  const { id } = store.add('https://a.example/');
  const last = Date.parse('2026-12-31T23:59:59.999Z');
  assert.deepEqual([store.take(id, 1, last - 1000), store.take(id, 1, last), store.take(id, 1, last + 1)], [true, false, true]);
  assert.equal(store.usage(id, last).used, 1);
  // A call counted just before midnight and given back after it leaves the new month alone.
  store.giveBack(id, last);
  assert.deepEqual([store.usage(id, last).used, store.usage(id, last + 1).used], [0, 1]);
  store.close();
});

test('requests that arrive together stop at the limit, and the AI is told why', async (t) => {
  const { store, id, ask } = await serve(t, 20);
  const replies = await Promise.all(Array.from({ length: 50 }, (_, visitor) => ask(`198.51.100.${visitor}`)));
  assert.equal(replies.filter((text) => text.includes('We sell kayaks')).length, 20);
  assert.equal(replies.filter((text) => text.includes('used its searches for this month')).length, 30);
  assert.equal(store.usage(id).used, 20);
});

test('only searches and page reads count, and a list of calls is refused', async (t) => {
  const { store, id, send, search } = await serve(t, 20);
  assert.equal((await send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 200);
  assert.equal((await send([search, search])).status, 400);
  assert.equal(store.usage(id).used, 0);
});

test('a search this service fails to do is not counted', async (t) => {
  class Broken extends Store {
    override search(): never { throw new Error('expected by this test'); }
  }
  t.mock.method(console, 'error', () => undefined);
  const { store, id, ask } = await serve(t, 20, new Broken(':memory:'));
  const reply = await ask();
  assert.match(reply, /fault of the service/);
  assert.doesNotMatch(reply, /expected by this test/);
  assert.equal(store.usage(id).used, 0);
});

test('one visitor cannot use up a site\'s month', async (t) => {
  // The limit for a minute comes first, so the clock moves on between groups of calls.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, id, ask } = await serve(t, 5000);
  for (let call = 0; call < CALLS_PER_VISITOR_DAY; call += 1) {
    if (call % 100 === 0) { t.mock.timers.tick(61_000); }
    assert.match(await ask(), /We sell kayaks/);
  }
  t.mock.timers.tick(61_000);
  assert.match(await ask(), /used their searches for today/);
  assert.match(await ask('198.51.100.2'), /We sell kayaks/);
  assert.equal(store.usage(id).used, CALLS_PER_VISITOR_DAY + 1);
});

test('a visitor is one address, or one IPv6 network', () => {
  assert.equal(groupOf('::ffff:198.51.100.7'), '198.51.100.7');
  assert.equal(groupOf('2001:db8:1:2:aaaa::1'), groupOf('2001:0db8:0001:0002:ffff:1:2:3'));
  assert.notEqual(groupOf('2001:db8:1:2::1'), groupOf('2001:db8:1:3::1'));
  assert.equal(groupOf('2001:db8::1'), '2001:db8:0:0::/64');
});
