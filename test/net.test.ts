import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { fetchPage, isPublicAddress } from '../src/net.ts';

test('only public addresses pass', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1',
    '2002:7f00:1::', '2001:db8::1', 'localhost', '']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test('a private address is refused however it is written', async () => {
  for (const address of ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest/meta-data/']) {
    await assert.rejects(fetchPage(address), /not on the public internet/, address);
  }
  await assert.rejects(fetchPage('http://localhost/'), /not on the public internet/);
  await assert.rejects(fetchPage('http://example.com:8080/'), /usual web ports/);
  await assert.rejects(fetchPage('file:///etc/passwd'), /Only http and https/);
  await assert.rejects(fetchPage('http://a:b@example.com/'), /user name/);
});

test('redirects, size and time are bounded', async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/loop') {
      response.writeHead(302, { location: '/loop' }).end();
    } else if (request.url === '/away') {
      response.writeHead(302, { location: 'http://other.test/' }).end();
    } else if (request.url === '/bomb') {
      response.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(3_000_000)));
    } else if (request.url === '/latin') {
      response.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' }).end(Buffer.from('caf\xe9', 'latin1'));
    }
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const local = { allowPrivate: true };
  await assert.rejects(fetchPage(`${site}/loop`, local), /Too many redirects/);
  await assert.rejects(fetchPage(`${site}/away`, { ...local, allow: (url) => url.hostname === '127.0.0.1' }), /outside this site/);
  await assert.rejects(fetchPage(`${site}/bomb`, { ...local, maxBytes: 1_000_000 }), /larger than 1 MB/);
  await assert.rejects(fetchPage(`${site}/hang`, { ...local, timeoutMs: 100 }), /too long/);
  assert.equal((await fetchPage(`${site}/latin`, local)).body, 'café');
});
