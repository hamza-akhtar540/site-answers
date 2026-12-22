// Measures the search over HTTP. The service runs in its own process on a copy of the database, holding a real site, and
// this process sends searches from many visitors at once. Use: npm run load [seconds] [at once]

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';

const [seconds, atOnce] = [Number(process.argv[2] ?? 15), Number(process.argv[3] ?? 32)];
const { questions } = JSON.parse(readFileSync(new URL('../eval/tensorpass-docs.json', import.meta.url), 'utf8')) as { questions: { ask: string }[] };
const folder = mkdtempSync(join(tmpdir(), 'site-answers-load-'));
const source = new Store(new URL('../data/site-answers.db', import.meta.url).pathname);
const site = source.sites().find((each) => each.address === 'https://tensorpass.app/docs' && each.indexedAt);
if (!site) {
  throw new Error('Read the site first, with npm run eval');
}
await source.backupTo(join(folder, 'site-answers.db'));
source.close();
// The usual limits would refuse most of this, so this copy of the service has none that matter here.
const child = spawn(process.execPath, ['--input-type=module', '-e', `
  import { startService } from ${JSON.stringify(new URL('../src/server.ts', import.meta.url).href)};
  import { PLANS } from ${JSON.stringify(new URL('../src/plans.ts', import.meta.url).href)};
  import { Store } from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)};
  const plans = { ...PLANS, demo: { ...PLANS.demo, callsPerMonth: 1e9 } };
  const { url } = await startService({ store: new Store(${JSON.stringify(join(folder, 'site-answers.db'))}), plans, siteCallsPerMinute: 1e9, clientIpHeader: 'x-test-ip' });
  console.log(url);
`], { stdio: ['ignore', 'pipe', 'inherit'] });
const url = await new Promise<string>((resolve) => { child.stdout.once('data', (data) => resolve(String(data).trim())); });

const times: number[] = [];
let failed = 0;
let sent = 0;
const until = performance.now() + seconds * 1000;
async function visitor() {
  while (performance.now() < until) {
    sent += 1;
    const ask = questions[sent % questions.length]!.ask;
    const at = performance.now();
    const reply = await fetch(`${url}/mcp/${site!.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-test-ip': `10.${(sent >> 16) & 255}.${(sent >> 8) & 255}.${sent & 255}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_site', arguments: { query: ask } } }),
    });
    const text = await reply.text();
    times.push(performance.now() - at);
    failed += Number(reply.status !== 200 || !text.includes('https://tensorpass.app/docs'));
  }
}
await Promise.all(Array.from({ length: atOnce }, visitor));
child.kill();
times.sort((left, right) => left - right);
const share = (part: number) => `${times[Math.floor(times.length * part)]!.toFixed(1)} ms`;
console.log(`${site.pages} pages, ${atOnce} at once for ${seconds} s: ${times.length} searches, ${Math.round(times.length / seconds)} a second, `
  + `${failed} failed. Half took under ${share(0.5)}, 95% under ${share(0.95)}, 99% under ${share(0.99)}.`);
rmSync(folder, { recursive: true });
