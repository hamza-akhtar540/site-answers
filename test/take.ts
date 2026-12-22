// Run by metering.test.ts in several processes at once: takes calls from one site's month and prints how many it got.
import { Store } from '../src/store.ts';

const [file, id, limit, tries] = process.argv.slice(2) as [string, string, string, string];
const store = new Store(file);
let got = 0;
for (let attempt = 0; attempt < Number(tries); attempt += 1) {
  got += Number(store.take(id, Number(limit)));
}
store.close();
console.log(got);
