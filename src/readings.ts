// The work behind the pages: the queue of sites to read, the check that a site has its lines, and the regular sweep that
// deletes what has expired and reads verified sites again.

import { crawl, bareHost } from './crawl.ts';
import type { CrawlOptions } from './crawl.ts';
import { findProof } from './ownership.ts';
import type { Proof } from './ownership.ts';
import { DAY, HOUR, MAX_VERIFIED_PER_HOST, MISSING_DAYS, PLANS, REREAD_MS, SEARCH_LOG_DAYS } from './plans.ts';
import type { Limits, Plan } from './plans.ts';
import { rateLimit } from './rateLimit.ts';
import type { Site, Store } from './store.ts';

const AT_ONCE = 2;
const MAX_WAITING = 20;
const MAX_CHECKS = 4;

export class Busy extends Error {}

interface Running {
  progress: { done: number; found: number };
  controller: AbortController;
}

export interface ReadingsOptions {
  store: Store;
  // The address a site's chat calls, which is what proves the lines are its own.
  mcpOf: (id: string) => string;
  crawlOptions?: CrawlOptions;
  plans?: Record<Plan, Limits>;
}

export class Readings {
  private readonly options: ReadingsOptions;
  private readonly plans: Record<Plan, Limits>;
  private readonly waiting: string[] = [];
  private readonly running = new Map<string, Running>();
  private readonly checks = new Map<string, Promise<Proof>>();
  // Strangers may ask for any site to be read. This keeps the service from being used to flood one.
  private readonly hostLimit = rateLimit(10, { windowMs: HOUR });
  private readonly stopping = new AbortController();

  constructor(options: ReadingsOptions) {
    this.options = options;
    this.plans = options.plans ?? PLANS;
  }

  get size() {
    return { running: this.running.size, waiting: this.waiting.length };
  }

  progress(id: string) {
    return this.running.get(id)?.progress ?? null;
  }

  // Refuses before anything is stored, so a refused address leaves nothing behind.
  checkRoom(address: string) {
    if (this.waiting.length >= MAX_WAITING) {
      throw new Busy('Many sites are being read right now. Try again in a few minutes.');
    }
    if (!this.hostLimit(bareHost(new URL(address).host))) {
      throw new Busy('This site was read many times in the last hour. Try again later.');
    }
  }

  add(id: string) {
    if (!this.running.has(id) && !this.waiting.includes(id)) {
      this.options.store.markReading(id);
      this.waiting.push(id);
      this.next();
    }
  }

  private next() {
    while (this.running.size < AT_ONCE && this.waiting.length && !this.stopping.signal.aborted) {
      const site = this.options.store.site(this.waiting.shift()!);
      if (site) {
        const job: Running = { progress: { done: 0, found: 1 }, controller: new AbortController() };
        this.running.set(site.id, job);
        void this.read(site, job).finally(() => {
          this.running.delete(site.id);
          // The lines were found while the trial was being read, so the rest of the site can be read now.
          if (site.plan === 'trial' && this.options.store.site(site.id)?.plan === 'verified') {
            this.add(site.id);
          }
          this.next();
        });
      }
    }
  }

  private async read(site: Site, { progress, controller }: Running) {
    const { store, crawlOptions } = this.options;
    const { pages, readingMs } = this.plans[site.plan];
    try {
      const signal = AbortSignal.any([controller.signal, this.stopping.signal]);
      if (site.plan === 'verified') {
        const proof = await this.check(site);
        if (proof !== 'found') {
          throw new Error(proof === 'missing' ? 'The two lines are no longer on this site' : 'The site could not be opened');
        }
      }
      store.finishReading(site.id, await crawl(site.address, {
        ...crawlOptions, maxPages: pages, maxMs: readingMs, signal,
        onProgress: (done, found) => Object.assign(progress, { done, found }),
      }));
    } catch (error) {
      if (!this.stopping.signal.aborted) {
        store.failReading(site.id, error instanceof Error ? error.message : String(error));
      }
    }
  }

  // One check at a time for a site: a second caller gets the first one's result.
  check(site: Site, now = Date.now()): Promise<Proof> {
    const already = this.checks.get(site.id);
    if (already) {
      return already;
    }
    if (this.checks.size >= MAX_CHECKS) {
      throw new Busy('Other sites are being checked right now. Try again in a moment.');
    }
    const { store, mcpOf, crawlOptions } = this.options;
    const check = findProof(site.address, mcpOf(site.id), { allowPrivate: crawlOptions?.allowPrivate, signal: this.stopping.signal })
      .then((proof) => {
        if (this.stopping.signal.aborted) {
          return proof;
        }
        if (proof === 'found' && site.plan === 'trial') {
          if (!store.verify(site.id, MAX_VERIFIED_PER_HOST, now)) {
            throw new Busy(`This service holds ${MAX_VERIFIED_PER_HOST} sites on this host already.`);
          }
          this.add(site.id);
        } else if (proof === 'found') {
          store.setMissing(site.id, null);
        } else if (proof === 'missing' && site.plan === 'verified') {
          store.setMissing(site.id, now, now + MISSING_DAYS * DAY);
        }
        return proof;
      })
      .finally(() => this.checks.delete(site.id));
    this.checks.set(site.id, check);
    return check;
  }

  remove(id: string) {
    const at = this.waiting.indexOf(id);
    if (at >= 0) {
      this.waiting.splice(at, 1);
    }
    this.running.get(id)?.controller.abort(new Error('The site was deleted'));
    this.options.store.remove(id);
  }

  sweep(now = Date.now()) {
    const { store } = this.options;
    store.expired(now).forEach((id) => this.remove(id));
    store.forgetSearches(now - SEARCH_LOG_DAYS * DAY);
    const room = Math.max(0, AT_ONCE + 1 - this.running.size - this.waiting.length);
    store.dueForReading(now - REREAD_MS, room).forEach((id) => this.add(id));
  }

  // Resolves once nothing is running, so the database can be closed.
  async close() {
    this.stopping.abort(new Error('The service is stopping'));
    this.waiting.length = 0;
    while (this.running.size || this.checks.size) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
