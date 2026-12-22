// Scores the search on questions whose answering pages are known: how often one of them comes first, in the first
// three and in the first five passages. It reads the site first unless the database holds it already.

import { mkdirSync, readFileSync } from 'node:fs';
import { crawl } from '../src/crawl.ts';
import { Store } from '../src/store.ts';

interface Questions { site: string; questions: { ask: string; pages: string[] }[] }

const { site: address, questions } = JSON.parse(
  readFileSync(new URL(process.argv[2] ?? './tensorpass-docs.json', import.meta.url), 'utf8')) as Questions;
mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
const store = new Store(new URL('../data/site-answers.db', import.meta.url).pathname);
let site = store.sites().find((each) => each.address === address && each.indexedAt);
if (!site) {
  const { id } = store.add(address);
  store.markReading(id);
  const started = Date.now();
  store.finishReading(id, await crawl(address));
  site = store.site(id)!;
  console.log(`Read in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
console.log(`${site.pages} pages, ${site.passages} passages, ${site.skipped.length} left out`);
const ranks = questions.map(({ ask, pages }) => {
  const found = store.search(site.id, ask, 5).map(({ url }) => new URL(url).pathname);
  const rank = found.findIndex((path) => pages.includes(path)) + 1;
  if (rank !== 1) {
    console.log(`${rank ? `#${rank}` : 'MISS'}  ${ask}\n      got ${[...new Set(found)].join(', ')}`);
  }
  return rank;
});
for (const top of [1, 3, 5]) {
  const good = ranks.filter((rank) => rank && rank <= top).length;
  console.log(`right page in the first ${top}: ${good} of ${ranks.length}`);
}
store.close();
