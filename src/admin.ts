// For the person who runs the service: list the sites, add a demo, or delete a site.

import { join, resolve } from 'node:path';
import { crawl, siteAddress } from './crawl.ts';
import { PLANS } from './plans.ts';
import { Store } from './store.ts';

const [command, value = ''] = process.argv.slice(2);
const store = new Store(join(resolve(process.env.DATA_DIR ?? join(import.meta.dirname, '../data')), 'site-answers.db'));
if (command === 'list') {
  console.table(store.sites().map(({ id, address, plan, status, pages, expiresAt }) => (
    { id, address, plan, status, pages, used: store.usage(id).used, expires: expiresAt?.slice(0, 10) ?? '' })));
} else if (command === 'demo' && value) {
  const { href } = siteAddress(value);
  const { id } = store.add(href, { plan: 'demo' });
  store.markReading(id);
  try {
    store.finishReading(id, await crawl(href, { maxPages: PLANS.demo.pages, maxMs: PLANS.demo.readingMs }));
    console.log(`Read ${store.site(id)!.pages} pages. Open /preview/${id}`);
  } catch (error) {
    store.failReading(id, (error as Error).message);
    throw error;
  }
} else if (command === 'delete' && store.site(value)) {
  store.remove(value);
  console.log('Deleted');
} else {
  console.log('Use: npm run admin -- list | demo <address> | delete <id>');
  process.exitCode = 1;
}
store.close();
