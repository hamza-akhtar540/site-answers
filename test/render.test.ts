// A site that sends an empty page and writes it with a script, read in the installed Chrome.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { crawl } from '../src/crawl.ts';
import { startGuardedProxy } from '../src/guardedProxy.ts';
import { PageRenderer } from '../src/render.ts';

const APP = `<!doctype html><title>App</title><style>.off{display:none}.old{text-decoration:line-through}.row{display:flex}</style><div id="root"></div><script>
  const pages = { '/': '<h1>Home</h1><p>We sell kayaks.</p><p class="off">Secret</p><a href="/pricing">Pricing</a>',
    '/pricing': '<h1>Pricing</h1><div><span class="old">400 euros</span> <b>300 euros</b></div><div class="row"><span>Red</span><span>Blue</span></div><details><summary>Can I return it?</summary>Yes, for 30 days.</details>' };
  setTimeout(() => { document.getElementById('root').innerHTML = '<main>' + pages[location.pathname] + '</main><footer><a href="mailto:hi@kayak.example">Mail</a></footer>'; }, 200);
</script>`;

async function serve(t: { after: (work: () => void) => void }, answer: () => void = () => undefined) {
  const server = createServer((request, response) => {
    answer();
    const file = request.url === '/robots.txt' || request.url === '/sitemap.xml';
    response.writeHead(file ? 404 : 200, { 'content-type': 'text/html' }).end(file ? '' : APP);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('a site written by JavaScript is read, with the links its script adds', async (t) => {
  const site = await serve(t);
  const { pages } = await crawl(site, { allowPrivate: true, delayMs: 0 });
  assert.deepEqual(pages.map(({ title, sections }) => [title, sections.flatMap(({ blocks }) => blocks)]),
    [['Home', ['We sell kayaks.', 'Pricing', 'Email: hi@kayak.example']],
      ['Pricing', ['(crossed out: 400 euros) 300 euros', 'Red', 'Blue', 'Can I return it?', 'Yes, for 30 days.']]]);
});

test('the browser cannot reach this computer or a private network', async (t) => {
  let asked = 0;
  const site = await serve(t, () => { asked += 1; });
  const renderer = new PageRenderer();
  t.after(() => renderer.close());
  for (const address of [site, site.replace('127.0.0.1', 'localhost')]) {
    const page = await renderer.render(address).catch(() => null);
    assert.ok(!page?.html.includes('kayak'), address);
  }
  assert.equal(asked, 0);
});

test('the proxy refuses private addresses and other ports', async (t) => {
  const { connect } = await import('node:net');
  const proxy = await startGuardedProxy();
  t.after(proxy.close);
  const ask = (target: string) => new Promise<string>((resolve) => {
    const socket = connect(Number(new URL(proxy.url).port), '127.0.0.1', () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    let reply = '';
    socket.on('data', (chunk) => { reply += chunk; });
    socket.on('close', () => resolve(reply));
  });
  for (const target of ['127.0.0.1:443', '169.254.169.254:80', '[::1]:443', 'example.com:22']) {
    assert.match(await ask(target), /^HTTP\/1\.1 403/, target);
  }
  assert.equal(await ask('localhost:443'), '');
});

test('a page whose script never ends is given up, and the next page is still read', async (t) => {
  const pages: Record<string, string> = {
    '/stuck': '<p>x</p><script>addEventListener("load", () => setTimeout(() => { while (true); }, 50));</script>',
    '/fine': '<p>Fine words.</p>',
  };
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end(pages[request.url!] ?? '');
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const renderer = new PageRenderer({ allowPrivate: true, pageMs: 4000 });
  t.after(() => renderer.close());
  const started = Date.now();
  await assert.rejects(renderer.render(`${site}/stuck`));
  assert.ok(Date.now() - started < 15_000);
  assert.match((await renderer.render(`${site}/fine`)).html, /Fine words/);
});
