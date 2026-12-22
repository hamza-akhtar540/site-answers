// The whole path on a small site served by this test: read it, search it, and call its tools with a real MCP client.
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes as Tree } from 'parse5';
import { snippet } from '../src/snippet.ts';
import { originsOf, startService } from '../src/server.ts';
import { Store } from '../src/store.ts';

const page = (title: string, body: string) => `<title>${title}</title><main><h1>${title}</h1>${body}<p>Was this helpful?</p></main>`;
const PAGES: Record<string, string> = {
  '/': page('Home', '<p>Welcome to the shop.</p><a href="/returns">r</a><a href="/delivery">d</a><a href="/private/x">p</a>'),
  '/returns': page('Returns', '<h2 id="how">How to return</h2><p>Returning an order is free for 30 days.</p><a href="/zh">zh</a>'),
  '/delivery': page('Delivery', '<p>We deliver to Lyon in two days. Late? Write to help@shop.example.</p><a href="/long">l</a><a href="/hidden">h</a><a href="https://other.example/">o</a>'),
  '/zh': page('退货', '<p>您可以在三十天内免费退货。</p>'),
  '/long': page('Terms', `<p>${'A long sentence about terms. '.repeat(500)}</p><p>The last clause names Zanzibar.</p>`),
  '/hidden': `<meta name="robots" content="noindex">${page('Hidden', '<p>Do not list this.</p>')}`,
  '/private/x': page('Private', '<p>Private words.</p>'),
};
let broken = false;
const shop = createServer((request, response) => {
  const path = request.url ?? '/';
  if (path === '/robots.txt') {
    response.end('User-agent: *\nDisallow: /private');
  } else if (broken || !(path in PAGES)) {
    response.writeHead(404).end();
  } else {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGES[path]);
  }
});
const elementsOf = (html: string) => parseFragment(html).childNodes.filter((node): node is Tree.Element => 'tagName' in node);
const store = new Store(':memory:');
let service: Awaited<ReturnType<typeof startService>>;
let address = '';
let id = '';
let cookie = '';
const crawlOptions = { allowPrivate: true, delayMs: 0 };

async function read() {
  const reply = await fetch(`${service.url}/api/sites`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ address }) });
  assert.equal(reply.status, 202);
  cookie = reply.headers.get('set-cookie')?.split(';')[0] ?? cookie;
  ({ id } = await reply.json() as { id: string });
  while (store.site(id)!.status === 'reading') {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return store.site(id)!;
}

async function withClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${service.url}/mcp/${id}`)) as Parameters<Client['connect']>[0]);
  try {
    return await work(client);
  } finally {
    await client.close();
  }
}
const textOf = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;
const call = (name: string, args: Record<string, unknown>) => withClient((client) => client.callTool({ name, arguments: args }));

before(async () => {
  await new Promise<void>((resolve) => { shop.listen(0, '127.0.0.1', resolve); });
  address = `http://127.0.0.1:${(shop.address() as AddressInfo).port}/`;
  service = await startService({ store, crawlOptions });
  assert.equal((await read()).status, 'ready');
});
after(async () => {
  await service.close();
  shop.closeAllConnections();
  shop.close();
  store.close();
});

test('the reading follows links, and obeys robots.txt and noindex', () => {
  const site = store.site(id)!;
  assert.equal(site.pages, 5);
  assert.deepEqual(site.skipped.map(({ url, reason }) => [new URL(url).pathname, reason]).sort(),
    [['/hidden', 'noindex'], ['/private/x', 'robots.txt']]);
  assert.equal(store.page(id, '/returns')!.text.includes('Was this helpful?'), false);
});

test('the tools find a passage by other forms of its words, and give its address as a field', async () => {
  const hits = JSON.parse(textOf(await call('search_site', { query: 'how do returns work?' })));
  assert.equal(hits[0].url, `${address}returns#how`);
  assert.match(hits[0].text, /free for 30 days/);
  assert.match(textOf(await call('search_site', { query: '免费退货' })), /三十天/);
  assert.equal(textOf(await call('search_site', { query: 'xylophone' })), '[]');
  assert.deepEqual(store.activity(id).missed.map(({ query }) => query), ['xylophone']);
});

test('an email address in a passage is also a field, so an answer may give it', async () => {
  const [hit] = JSON.parse(textOf(await call('search_site', { query: 'late delivery' })));
  assert.deepEqual(hit.emails, ['help@shop.example']);
});

test('query syntax in a question is read as words', async () => {
  for (const query of ['"', 'a" OR "b', 'NEAR(x', 'title:*', '-', '?!', "'; DROP TABLE pages; --"]) {
    assert.ok(!(await call('search_site', { query })).isError, query);
  }
  assert.equal(store.site(id)!.pages, 5);
});

test('a long page comes in parts that reach its last words', async () => {
  const first = JSON.parse(textOf(await call('read_page', { url: `${address}long` })));
  assert.ok(first.parts > 1 && !first.text.includes('Zanzibar'));
  const last = JSON.parse(textOf(await call('read_page', { url: `${address}long#x`, part: first.parts })));
  assert.match(last.text, /Zanzibar/);
  assert.equal((await call('read_page', { url: `${address}private/x` })).isError, true);
  assert.equal((await call('read_page', { url: `${address}long`, part: 99 })).isError, true);
});

const post = (path: string, headers: Record<string, string>, body = '{}') => new Promise<number>((resolve, reject) => {
  const request = httpRequest(`${service.url}${path}`, { method: 'POST', headers }, (response) => {
    response.resume();
    resolve(response.statusCode!);
  });
  request.on('error', reject);
  request.end(body);
});

test('only this service reaches a trial\'s tools from a browser', async () => {
  const preflight = (origin: string) => fetch(`${service.url}/mcp/${id}`, {
    method: 'OPTIONS', headers: { origin, 'access-control-request-headers': 'content-type,mcp-method' },
  });
  assert.equal((await preflight(new URL(address).origin)).status, 403);
  const allowed = await preflight(service.url);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), service.url);
  assert.equal(allowed.headers.get('access-control-allow-headers'), 'content-type,mcp-method');
  assert.equal((await preflight('https://evil.example')).status, 403);
  assert.equal(await post(`/mcp/${id}`, { host: 'evil.example' }), 421);
  assert.equal(await post('/api/sites', { origin: 'https://evil.example' }, JSON.stringify({ address })), 403);
  assert.equal(await post(`/mcp/${id}`, { 'content-type': 'application/json' }, 'x'.repeat(20_000)), 413);
  assert.deepEqual(originsOf('https://www.shop.example/docs'), ['https://shop.example', 'https://www.shop.example']);
});

test('one site never gives another site\'s pages', () => {
  const other = store.add('https://other.example/');
  store.finishReading(other.id, { siteName: '<script>alert(1)</script>', skipped: [], truncated: false,
    pages: [{ url: 'https://other.example/', title: 'Other', sections: [{ heading: 'Other', anchor: null, blocks: ['Returning a kayak.'] }] }] });
  assert.deepEqual(store.search(other.id, 'returning delivery Lyon').map(({ url }) => url), ['https://other.example/']);
  assert.equal(store.search(id, 'kayak').length, 0);
  assert.equal(store.page(other.id, `${address}returns`), null);
});

test('a price is found by a question about cost, with no such word beside it', () => {
  const site = store.add('https://plans.example/');
  const section = (heading: string, text: string) => ({ heading, anchor: null, blocks: [text] });
  store.finishReading(site.id, { siteName: null, skipped: [], truncated: false, pages: [{ url: 'https://plans.example/', title: 'Plans',
    sections: [section('Reports', 'See the landed cost of each order, and what it adds up to.'), section('Pro', '$100/mo (crossed out: $297/mo)'), section('Team', 'Two founders.')] }] });
  assert.equal(store.search(site.id, 'How much does it cost?')[0]!.heading, 'Pro');
  assert.equal(store.search(site.id, 'pro reports team').length, 3);
});

test('the page about a thing comes before a page that mentions it under a heading', () => {
  const site = store.add('https://docs.example/');
  const page = (name: string, heading: string, text: string) => ({ url: `https://docs.example/${name}`, title: name,
    sections: [{ heading, anchor: null, blocks: [text] }] });
  store.finishReading(site.id, { siteName: null, skipped: [], truncated: false, pages: [
    page('React', 'Get your site key', 'Get a site key with this command.'),
    page('Site keys', 'On the owners page', 'Sign in, type your domain and press Next. TensorPass reads the name, a line and an icon from its pages. You can copy or revoke any key there.'),
    page('How it works', 'Reading', 'It reads the text of a page, and it reads the headings.'),
    page('Limits', 'Files', 'It does not read PDF files, images or films, which many sites also hold beside their pages of text.'),
    ...['Vue', 'Colours', 'Billing', 'Languages', 'Phones', 'Privacy', 'Errors', 'Speed'].map((name) => page(name, name, `Get started with ${name}.`))] });
  assert.equal(store.search(site.id, 'How do I get a site key?')[0]!.title, 'Site keys');
  assert.equal(store.search(site.id, 'can it read PDF files')[0]!.title, 'Limits');
});

test('a section several pages repeat is found once', () => {
  const site = store.add('https://guides.example/');
  const pages = ['a', 'b', 'c'].map((name) => ({ url: `https://guides.example/${name}`, title: name,
    sections: [{ heading: 'Get a key', anchor: null, blocks: ['Create your key on the owners page.'] }] }));
  pages.push({ url: 'https://guides.example/key', title: 'Key', sections: [{ heading: 'Key', anchor: null, blocks: ['A key names the site.'] }] });
  store.finishReading(site.id, { siteName: null, skipped: [], truncated: false, pages });
  assert.equal(store.search(site.id, 'key').length, 2);
});

test('the pasted lines hold any name as text, in valid attributes', () => {
  const site = { ...store.site(id)!, name: `Bob's "Best" <b>&amp;` };
  const chat = [...elementsOf(snippet(site, 'http://localhost:1', { siteKey: '"><script>' }))];
  assert.deepEqual(chat.map(({ tagName }) => tagName), ['script', 'aiconnect-chat']);
  const read = (name: string) => chat[1]!.attrs.find((each) => each.name === name)!.value;
  assert.equal(read('heading'), `Ask ${site.name}`);
  assert.deepEqual(JSON.parse(read('guards')), { allowedLinkHosts: ['127.0.0.1'] });
});

test('a site\'s name is written as text in the preview', async () => {
  const other = store.sites().find((site) => site.address === 'https://other.example/')!;
  const html = await (await fetch(`${service.url}/preview/${other.id}`)).text();
  assert.equal(html.includes('<script>alert(1)'), false);
});

test('a reading that fails keeps the pages of the one before and the same id', async () => {
  const before = id;
  broken = true;
  const site = await read();
  broken = false;
  assert.equal(site.id, before);
  assert.equal(site.status, 'ready');
  assert.match(site.error!, /404|No page/);
  assert.equal(store.search(id, 'returns').length > 0, true);
});
