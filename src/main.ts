// Starts the service with settings from the environment, keeps daily copies of the database, and stops cleanly.

import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DAY } from './plans.ts';
import { startService } from './server.ts';
import { Store } from './store.ts';

const KEPT_COPIES = 3;
const { PORT, HOST, PUBLIC_URL, DATA_DIR, CLIENT_IP_HEADER, LOG } = process.env;
const data = resolve(DATA_DIR ?? join(import.meta.dirname, '../data'));
const copies = join(data, 'copies');
mkdirSync(copies, { recursive: true });

const store = new Store(join(data, 'site-answers.db'));
const service = await startService({
  store, port: Number(PORT ?? 4700), listenOn: HOST, publicUrl: PUBLIC_URL, clientIpHeader: CLIENT_IP_HEADER,
  log: LOG === 'off' ? undefined : (entry) => console.log(JSON.stringify(entry)),
});
console.log(`Open ${service.url}`);

async function copy() {
  const name = `${new Date().toISOString().slice(0, 10)}.db`;
  await store.backupTo(join(copies, `${name}.part`));
  // Only a finished copy gets its real name.
  renameSync(join(copies, `${name}.part`), join(copies, name));
  for (const old of readdirSync(copies).filter((each) => each.endsWith('.db')).sort().slice(0, -KEPT_COPIES)) {
    rmSync(join(copies, old));
  }
}
const keepCopy = () => copy().catch((error: unknown) => console.error('The copy of the database failed', error));
const copying = setInterval(keepCopy, DAY);
void keepCopy();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    clearInterval(copying);
    await service.close();
    store.close();
    process.exit(0);
  });
}
